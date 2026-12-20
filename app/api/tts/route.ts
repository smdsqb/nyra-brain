/**
 * /api/tts — text-to-speech for the free lanes (voice test panel + talk mode).
 * Uses gemini-2.5-flash-preview-tts (same "Kore" voice as the Live lane) and
 * wraps the returned PCM in a WAV container. If the TTS model is unavailable
 * on the caller's key/tier, returns fallback:"browser" so the client uses the
 * free built-in speechSynthesis instead — the feature never hard-fails.
 */

import { GoogleGenAI, Modality } from "@google/genai";
import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { TTS_MODEL, TTS_VOICE } from "@/lib/megamind";
import { pcmToWavBase64 } from "@/lib/audio-wav";

export const runtime = "nodejs";

interface TtsRequest {
  text?: string;
}

export async function POST(request: Request): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return NextResponse.json({ error: "GEMINI_API_KEY is not set." }, { status: 500 });

  const body = (await request.json().catch(() => ({}))) as TtsRequest;
  const text = body.text?.trim();
  if (!text) return NextResponse.json({ error: "text is required" }, { status: 400 });
  if (text.length > 1200) return NextResponse.json({ error: "text too long for one spoken reply (max 1200 chars)" }, { status: 400 });

  const store = getStore();
  const ai = new GoogleGenAI({ apiKey });
  try {
    const resp = await ai.models.generateContent({
      model: TTS_MODEL,
      contents: [{ role: "user", parts: [{ text }] }],
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
      },
    });
    const inline = resp.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.mimeType?.startsWith("audio/"))?.inlineData;
    if (!inline?.data) return NextResponse.json({ error: "TTS returned no audio", fallback: "browser" }, { status: 502 });

    // TTS emits s16le PCM (usually 24 kHz); parse the rate from the mimeType.
    const rateMatch = /rate=(\d+)/.exec(inline.mimeType ?? "");
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const wav = pcmToWavBase64(inline.data, sampleRate);
    addEvent(store, "system", "tts_ok", `${TTS_MODEL} voice=${TTS_VOICE} ${inline.data.length} pcm bytes -> wav`);
    return NextResponse.json({ audio: wav, mimeType: "audio/wav", voice: TTS_VOICE, model: TTS_MODEL });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "system", "tts_error", `${message} — client should fall back to speechSynthesis`, "warning");
    return NextResponse.json({ error: `TTS failed: ${message}`, fallback: "browser" }, { status: 502 });
  }
}
