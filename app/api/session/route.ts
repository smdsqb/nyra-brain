/**
 * /api/session — DEVICE CONTRACT endpoint.
 * Mints a short-lived ephemeral token for the browser (or ESP32 glasses) to
 * open a DIRECT WebSocket to the Gemini Live endpoint. The server-held
 * GEMINI_API_KEY never leaves this route; the persona, tools and audio config
 * are LOCKED into the token via liveConnectConstraints.
 *
 * LIVE MODEL LADDER (?model= from the allowlist): the user's free tier gives
 * the newer Live models UNLIMITED sessions/day (Gemini 2.5 Flash Native Audio
 * Dialog even has a 1M TPM budget) while Gemini Live 1 is capped at 5 RPM /
 * 20 RPD. The client walks this list top-down: whichever model opens first
 * wins, so a quota hit on one never leaves her voiceless.
 */

import { GoogleGenAI, MediaResolution, Modality, Type } from "@google/genai";
import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { NYRA_SYSTEM_INSTRUCTION, toolDeclarations } from "@/lib/prompts";
import { resolveLiveModels, sessionRotationCounter } from "@/lib/live-models";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json(
      { error: "GEMINI_API_KEY is not set. Add it to .env.local (local) or Vercel env settings (deployed)." },
      { status: 500 },
    );
  }
  // Discover the Live-capable models that REALLY exist on this key (the user
  // hit "not found" on guessed IDs). Ordered best-first; env override wins.
  const ladder = await resolveLiveModels(apiKey);
  const url = new URL(request.url);
  const requested = url.searchParams.get("model")?.trim();
  // ROTATION (the user's ask): "keep using those all models in turn, don't
  // just depend on one." Each new session advances a persistent counter, so
  // sessions take turns starting at gemini-4-live, then gemini-3.8-live,
  // then the native-audio preview, then gemini-live-1 — the rest of the
  // ladder follows in order as fallback. An explicitly requested model
  // (reconnect ?model=) still wins so resumed sessions stay on their model.
  const rotateBy = sessionRotationCounter();
  const rotated = ladder.candidates.map((_, i) => ladder.candidates[(i + rotateBy) % ladder.candidates.length]!);
  const model = requested && ladder.candidates.includes(requested) ? requested : rotated[0];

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
          model,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: NYRA_SYSTEM_INSTRUCTION,
            mediaResolution: ["MEDIA_RESOLUTION_LOW", "MEDIA_RESOLUTION_MEDIUM", "MEDIA_RESOLUTION_HIGH"].includes(process.env.NEXT_PUBLIC_VISION_RESOLUTION ?? "")
              ? (process.env.NEXT_PUBLIC_VISION_RESOLUTION as MediaResolution)
              : MediaResolution.MEDIA_RESOLUTION_LOW,
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: toolDeclarations(Type),
            temperature: 0.8,
          },
        },
      },
    });

    addEvent(getStore(), "api", "session_minted", `Ephemeral Live token minted (model ${model}, ladder ${ladder.source}: ${ladder.candidates.join(", ")}, expires ${expireTime})`);
    return NextResponse.json({ token: token.name, model, expireTime, newSessionExpireTime, candidates: ladder.candidates, ladderSource: ladder.source });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(getStore(), "api", "session_error", `Token mint failed (${model}): ${message}`, "warning");
    const hint = message.includes("404")
      ? " (404 on mint: ephemeral tokens require apiVersion v1alpha and a Gemini Developer API key — not a Vertex AI / service-account key)"
      : "";
    return NextResponse.json({ error: `Token mint failed: ${message}${hint}`, model, candidates: ladder.candidates, ladderSource: ladder.source }, { status: 502 });
  }
}
