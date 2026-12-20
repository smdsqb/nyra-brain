/**
 * lib/watchman.ts — the megamind's peripheral vision, CONTINUOUS and REACTIVE.
 *
 * The browser bursts a full-resolution frame to /api/watchman every 2 s
 * (gated by a frame-diff so static scenes cost nothing). A vision-capable
 * model — volume-first ladder: gemma-4 30 RPM / 14.4K RPD, then flash-lites —
 * looks at it with the conductor context and answers STRICT JSON. The user's
 * explicit requirement: EVERY wave, EVERY smile, EVERY gesture gets a spoken
 * reaction, every time. The 10 s gap only suppresses VERBATIM repeats of the
 * same line, not new moments.
 */

import { isQuotaError, resolveLadder, runWithTextModel } from "./model-router";
import type { NyraStore } from "./store";

/** Minimum gap between two IDENTICAL spoken cues — new moments still speak. */
export const WATCHMAN_CUE_GAP_MS = 10_000;
/**
 * Minimum gap between ANY two spoken cues. Without this the watchman fired
 * "Hello there!" reactions 8 s apart (12:44:57 and 12:45:05 in the user's
 * log) — a barrage of near-duplicate hellos that then also spoke LATE, after
 * the user's own typed exchange. Fresh moments still speak, just not in a
 * rapid-fire barrage.
 */
export const WATCHMAN_ANY_CUE_GAP_MS = 25_000;
let lastCueAt = 0;
let lastCueLine = "";

export function resetWatchmanForTests(): void {
  lastCueAt = 0;
  lastCueLine = "";
}

/** Test hook: pretend the last cue was spoken at `ts` (lets tests skip the 25 s gap). */
export function setWatchmanLastCueForTests(ts: number): void {
  lastCueAt = ts;
}

export interface WatchmanVerdict {
  speak: boolean;
  line: string;
}

export function watchmanSystemInstruction(): string {
  return [
    "You are the peripheral vision of Nyra, a warm voice companion for an elderly person. You receive one camera frame and brief context.",
    "Decide whether Nyra should SPEAK RIGHT NOW about what she sees. Answer ONLY compact JSON: {\"speak\": true|false, \"line\": \"...\"}",
    "THE CORE RULE: the user has explicitly asked Nyra to react EVERY TIME they wave, smile, give a thumbs up, or gesture at her. Every single time. If the frame shows a wave, a smile, a thumbs-up, a nod, a point, a gesture for attention, or the user showing her an object — speak, with a fresh, warm, natural reaction.",
    "Also speak for: signs of distress or danger (apparent fall, clutching chest, lying on the floor, smoke, open flame with nobody near); medicine, bottles or paperwork held toward the camera; a new person entering the room; the user appearing confused, lost or upset; major scene changes (lights off, door opening, the user leaving the frame).",
    "Stay silent (speak=false) ONLY for static, unchanged scenes with no gesture and no notable event: sitting still, reading, watching TV, an empty or dark or unclear frame.",
    "Vary your words — the context lists what Nyra recently said; never repeat it. `line` is what she says out loud: at most 18 words, warm, first person, no lists, no emoji, no stage directions, never a scene caption.",
  ].join(" ");
}

export function watchmanUserPrompt(store: NyraStore, now = new Date()): string {
  const turns = store.conversation
    .slice(-6)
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
    turns ? `Nyra's recent lines (vary your wording; do not repeat these): ${turns}.` : "",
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

function normalizeLine(line: string): string {
  return line.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
}

export function watchmanCoolingDown(now = Date.now()): boolean {
  return now - lastCueAt < WATCHMAN_CUE_GAP_MS;
}

export interface WatchmanResult extends WatchmanVerdict {
  model: string;
  fallbacks: string[];
  /** true when a verdict repeated the immediately-preceding line within the gap. */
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
    config: { systemInstruction: system, temperature: 0.4 },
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
  const ladder = await resolveLadder("watchman");
  const system = watchmanSystemInstruction();
  const prompt = watchmanUserPrompt(store);
  // Round-robin the ladder start so the burst cadence spreads across ALL the
  // key's models (gemma's 30 RPM alone covers the 2 s cadence; together with
  // the lites and flashes the sustained rate roughly triples).
  const run = await runWithTextModel(
    ladder,
    async (model) => {
      const text = await transport(model, frameBase64, prompt, system);
      const verdict = parseWatchmanVerdict(text);
      if (!verdict) throw new Error(`unparseable watchman reply: ${text.slice(0, 120)}`);
      return verdict;
    },
    {
      roundRobin: true,
      // A model that ignores the JSON contract gets cooled down too — the
      // next model in the ladder may format correctly.
      retryOn: (err) =>
        isQuotaError(err) || /unparseable watchman reply/i.test(err instanceof Error ? err.message : String(err)),
    },
  );
  const now = Date.now();
  let suppressedByGap = false;
  if (run.value.speak) {
    const duplicate = normalizeLine(run.value.line) === normalizeLine(lastCueLine);
    if (duplicate && watchmanCoolingDown(now)) {
      suppressedByGap = true; // same words within 10 s — hold it back
    } else if (now - lastCueAt < WATCHMAN_ANY_CUE_GAP_MS) {
      suppressedByGap = true; // ANY cue was spoken < 25 s ago — never barrage
    } else {
      lastCueAt = now;
      lastCueLine = run.value.line;
    }
  }
  return { ...run.value, model: run.model, fallbacks: run.fallbacks, suppressedByGap };
}
