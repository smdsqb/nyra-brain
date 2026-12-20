/**
 * lib/watchman.ts — the megamind's peripheral vision.
 *
 * The browser bursts a full-resolution frame to /api/watchman every 2.5 s.
 * A vision-capable model (Gemma 4 / flash-lite ladder) looks at it with the
 * conductor context and answers STRICT JSON: speak only when something
 * actually deserves Nyra's voice, else stay silent. This is what makes her
 * feel present — she notices, she doesn't wait to be asked.
 */

import { TEXT_LADDER, isQuotaError, runWithTextModel } from "./model-router";
import type { NyraStore } from "./store";

export const WATCHMAN_LADDER = TEXT_LADDER;

/** Minimum gap between two spoken cues — the watchman observes continuously but never nags. */
export const WATCHMAN_CUE_GAP_MS = 45_000;
let lastCueAt = 0;

export function resetWatchmanForTests(): void {
  lastCueAt = 0;
}

export interface WatchmanVerdict {
  speak: boolean;
  line: string;
}

export function watchmanSystemInstruction(): string {
  return [
    "You are the peripheral vision of Nyra, a warm voice companion for an elderly person. You receive one camera frame and brief context.",
    "Decide whether Nyra should SPEAK RIGHT NOW about what she sees. Answer ONLY compact JSON: {\"speak\": true|false, \"line\": \"...\"}",
    "Speak (speak=true) ONLY for moments that genuinely deserve her voice:",
    "- the user waves, gestures for attention, or seems to be showing her something",
    "- signs of distress or danger: apparent fall, clutching chest, lying on the floor, smoke, an open flame with nobody near it",
    "- the user holds medicine, a bottle or paperwork up toward the camera",
    "- someone new enters the room, or the user appears confused, lost or upset",
    "- a major change: lights just went off, a door opened, the user left the frame for a long time",
    "Stay silent (speak=false) for anything routine: sitting, watching TV, eating, reading, walking around, an unchanged room, or an unclear/dark frame.",
    "When speaking, `line` is what Nyra says out loud: at most 20 words, warm and natural, first person, no lists, no emoji, no stage directions.",
    "Never describe the scene in `line` like a caption; speak as Nyra herself.",
  ].join(" ");
}

export function watchmanUserPrompt(store: NyraStore, now = new Date()): string {
  const turns = store.conversation
    .slice(-4)
    .map((t) => `${t.role === "user" ? "USER" : "NYRA"}: ${t.text}`)
    .join(" | ");
  const memory = Object.entries(store.memory)
    .slice(0, 8)
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
  const ist = now.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
  return [
    `Time: ${ist} IST.`,
    memory ? `Known facts: ${memory}.` : "",
    turns ? `Recent conversation: ${turns}.` : "",
    "Look at the attached frame. Reply with the JSON verdict only.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Tolerant JSON extraction (models sometimes wrap in fences or prose). */
export function parseWatchmanVerdict(text: string): WatchmanVerdict | null {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) return null;
  try {
    const json = JSON.parse(match[0]) as { speak?: unknown; line?: unknown };
    if (typeof json.speak !== "boolean") return null;
    const line = typeof json.line === "string" ? json.line.trim() : "";
    if (json.speak && !line) return null;
    return { speak: json.speak, line };
  } catch {
    return null;
  }
}

export function watchmanCoolingDown(now = Date.now()): boolean {
  return now - lastCueAt < WATCHMAN_CUE_GAP_MS;
}

export interface WatchmanResult extends WatchmanVerdict {
  model: string;
  fallbacks: string[];
  /** true when a verdict wanted to speak but the 45 s gap suppressed it. */
  suppressedByGap?: boolean;
}

export type WatchmanTransport = (model: string, frameBase64: string, prompt: string, system: string) => Promise<string>;

/** Real transport: Gemini generateContent with the frame inline. */
const geminiTransport: WatchmanTransport = async (model, frameBase64, prompt, system) => {
  const { GoogleGenAI } = await import("@google/genai");
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");
  const ai = new GoogleGenAI({ apiKey });
  const resp = await ai.models.generateContent({
    model,
    contents: [
      {
        role: "user",
        parts: [{ inlineData: { mimeType: "image/jpeg", data: frameBase64 } }, { text: prompt }],
      },
    ],
    config: { systemInstruction: system, temperature: 0.2 },
  });
  return (
    (resp.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim() || ""
  );
};

/**
 * One watchman pass: one frame (JPEG bytes) + context -> verdict. Throws when
 * the whole ladder failed; the route decides how to answer that.
 */
export async function watchmanLook(
  store: NyraStore,
  frameBase64: string,
  transport: WatchmanTransport = geminiTransport,
): Promise<WatchmanResult> {
  const system = watchmanSystemInstruction();
  const prompt = watchmanUserPrompt(store);
  const run = await runWithTextModel(
    WATCHMAN_LADDER,
    async (model) => {
      const text = await transport(model, frameBase64, prompt, system);
      const verdict = parseWatchmanVerdict(text);
      if (!verdict) throw new Error(`unparseable watchman reply: ${text.slice(0, 120)}`);
      return verdict;
    },
    Date.now(),
    // A model that ignores the JSON contract gets cooled down too — the next
    // model in the ladder may format correctly.
    (err) => isQuotaError(err) || /unparseable watchman reply/i.test(err instanceof Error ? err.message : String(err)),
  );
  const now = Date.now();
  let suppressedByGap = false;
  if (run.value.speak) {
    if (watchmanCoolingDown(now)) {
      suppressedByGap = true;
    } else {
      lastCueAt = now;
    }
  }
  return { ...run.value, model: run.model, fallbacks: run.fallbacks, suppressedByGap };
}
