/**
 * /api/stt — speech-to-text for the free lanes (voice test panel + talk mode).
 * Accepts { audio: base64, mimeType } (webm/opus from MediaRecorder, wav, m4a)
 * and transcribes with the fast-capable model. The browser's own Web Speech
 * API stays the zero-cost primary in talk mode; this route is the robust,
 * browser-independent path and the fallback for unsupported browsers.
 */

import { GoogleGenAI } from "@google/genai";
import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { resolveLadder, runWithTextModel } from "@/lib/model-router";

export const runtime = "nodejs";

interface SttRequest {
  audio?: string;
  mimeType?: string;
  /** Optional context so numbers/names transcribe sensibly. */
  hint?: string;
}

export async function POST(request: Request): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return NextResponse.json({ error: "GEMINI_API_KEY is not set." }, { status: 500 });

  const body = (await request.json().catch(() => ({}))) as SttRequest;
  if (!body.audio) return NextResponse.json({ error: "audio (base64) is required" }, { status: 400 });
  const mimeType = body.mimeType?.trim() || "audio/webm";

  const store = getStore();
  const ai = new GoogleGenAI({ apiKey });
  try {
    const sttLadder = await resolveLadder("agent");
    const run = await runWithTextModel(sttLadder, (ladderModel) =>
      ai.models.generateContent({
        model: ladderModel,
        contents: [
        {
          role: "user",
          parts: [
            { text: `Transcribe this ${mimeType} audio recording verbatim. ${body.hint ? `Context (do not answer, only use to spell names/numbers): ${body.hint}` : ""} Return ONLY the transcript text, nothing else. Keep the speaker's language as-is.` },
            { inlineData: { mimeType, data: body.audio } },
          ],
        },
        ],
      }),
    );
    const text = (run.value.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
    if (!text) return NextResponse.json({ error: "no speech detected" }, { status: 422 });
    addEvent(store, "system", "stt_ok", `${mimeType} -> ${text.slice(0, 120)} (${run.model}${run.fallbacks.length ? `, after ${run.fallbacks.join(", ")}` : ""})`);
    return NextResponse.json({ text });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "system", "stt_error", message, "warning");
    return NextResponse.json({ error: `STT failed: ${message}` }, { status: 502 });
  }
}
