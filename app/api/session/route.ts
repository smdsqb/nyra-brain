/**
 * /api/session — DEVICE CONTRACT endpoint.
 * Mints a short-lived ephemeral token for the browser (or ESP32 glasses) to
 * open a DIRECT WebSocket to the Gemini Live endpoint. The server-held
 * GEMINI_API_KEY never leaves this route; the persona, tools and audio config
 * are LOCKED into the token via liveConnectConstraints.
 */

import { GoogleGenAI, MediaResolution, Modality, Type } from "@google/genai";
import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { LIVE_MODEL, NYRA_SYSTEM_INSTRUCTION, toolDeclarations } from "@/lib/prompts";

export const runtime = "nodejs";

export async function GET(): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      { error: "GEMINI_API_KEY is not set. Add it to .env.local (local) or Vercel env settings (deployed)." },
      { status: 500 },
    );
  }

  // Ephemeral auth tokens exist ONLY under v1alpha — the SDK's default v1beta
  // path returns a bare 404 {"message":""} (the exact failure this guards).
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1alpha" } });
  const now = Date.now();
  const newSessionExpireTime = new Date(now + 10 * 60_000).toISOString(); // 10 min to start a session
  const expireTime = new Date(now + 45 * 60_000).toISOString(); // sessions last up to 45 min

  try {
    const token = await ai.authTokens.create({
      config: {
        uses: 4, // reconnects via session resumption do not consume uses; headroom anyway
        expireTime,
        newSessionExpireTime,
        liveConnectConstraints: {
          model: LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: NYRA_SYSTEM_INSTRUCTION,
            mediaResolution: ["MEDIA_RESOLUTION_LOW", "MEDIA_RESOLUTION_MEDIUM", "MEDIA_RESOLUTION_HIGH"].includes(process.env.NEXT_PUBLIC_VISION_RESOLUTION ?? "")
              ? (process.env.NEXT_PUBLIC_VISION_RESOLUTION as MediaResolution)
              : MediaResolution.MEDIA_RESOLUTION_MEDIUM,
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: toolDeclarations(Type),
            temperature: 0.8,
          },
        },
      },
    });

    addEvent(getStore(), "api", "session_minted", `Ephemeral Live token minted (model ${LIVE_MODEL}, expires ${expireTime})`);
    return NextResponse.json({ token: token.name, model: LIVE_MODEL, expireTime, newSessionExpireTime });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(getStore(), "api", "session_error", `Token mint failed: ${message}`, "warning");
    const hint = message.includes("404")
      ? " (404 on mint: ephemeral tokens require apiVersion v1alpha and a Gemini Developer API key — not a Vertex AI / service-account key)"
      : "";
    return NextResponse.json({ error: `Token mint failed: ${message}${hint}` }, { status: 502 });
  }
}
