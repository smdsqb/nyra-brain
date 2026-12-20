/**
 * lib/megamind.ts — THE MEGA MIND: one identity ("Nyra"), several model lanes.
 *
 * VOICE + EYES: the Live ladder (2.5 Flash Native Audio Dialog — UNLIMITED
 * sessions/day and a 1M TPM budget — then 3 Flash Live / 3.8 Live / Live 1)
 * serves the live camera, live location and continuous voice presence.
 *
 * EVERYTHING ELSE runs through the model ladder (lib/model-router.ts), which
 * rotates across EVERY text model on the key — 3.6/3.8 Flash, Helium,
 * Hydrogen, flash-lites, Gemma 4 — cooling down any model that hits a rate
 * or quota error and falling to the next within the same request:
 *
 *   agent — function-calling loop with FULL server-side access: directions,
 *           transit, notifications, memory + Google Search grounding.
 *   fast  — direct answer for generic questions ("what's today's date",
 *           small talk, definitions).
 *   watch — the WATCHMAN (lib/watchman.ts): the browser bursts a camera
 *           frame every 2.5 s and a vision-capable model decides whether
 *           Nyra should speak about what she sees right now.
 *
 * The conductor keeps one shared conversation memory so every lane sees the
 * same context — Nyra sounds like one person, whichever model answers.
 */

import type { ConversationTurn } from "./types";
import { markDirty, type NyraStore } from "./store";

export type Lane = "live" | "agent" | "fast";

export const FAST_MODEL = process.env.GEMINI_FAST_MODEL?.trim() || "gemini-2.5-flash-lite";
export const AGENT_MODEL = process.env.GEMINI_AGENT_MODEL?.trim() || "gemini-2.5-flash";
export const TTS_MODEL = process.env.GEMINI_TTS_MODEL?.trim() || "gemini-2.5-flash-preview-tts";
export const TTS_VOICE = process.env.GEMINI_TTS_VOICE?.trim() || "Kore"; // matches the Live voice

export const LANE_MODEL_LABEL: Record<Lane, string> = {
  live: "Live ladder (4-live -> 3.8-live -> native-audio-preview -> live-1)",
  agent: "agent ladder (flash models, tools + internet)",
  fast: "fast ladder (all text models, no tools)",
};

// ---------------------------------------------------------------------------
// Router: decide which lane serves a turn.
// Heuristic pre-router is instant and free; the caller may confirm with a
// flash-lite classification when the heuristic is unsure (see routeRequest).
// ---------------------------------------------------------------------------

/** Patterns that NEED the Live lane (camera / continuous presence). */
const LIVE_RE =
  /\b(what (do you|can you) see|look at|take a (look|photo)|read (this|that|it)|what is this|what'?s (this|that|around|in front)|scan (this|my)|camera|surroundings|where am i|what am i holding|check the bottle|bottle|label|verify|medicine bottle|this text|on the screen|fall|help me|i fell)\b/i;

/** Patterns that need ACTIONS (tools / internet) -> agent lane. */
const AGENT_RE =
  /\b(schedule|remind|reminder|set an alarm|add (a|an|to)|call|message|notify|alert|text .* (for me|now)|directions|navigate|route|how (do i|to) get|bus|train|metro|transit|when is my|when'?s my|weather|news|search|google|find out|look up|latest|price of|stock|score|who won|send|order)\b/i;

export interface RouteDecision {
  lane: Lane;
  reason: string;
}

/**
 * Instant heuristic router. Returns `null` when unsure — the caller then
 * decides (classify with the fast model, or default to the fast lane).
 */
export function routeHeuristic(text: string): RouteDecision | null {
  const t = text.trim();
  if (!t) return { lane: "fast", reason: "empty input" };
  if (LIVE_RE.test(t)) return { lane: "live", reason: "camera/surroundings intent" };
  if (AGENT_RE.test(t)) return { lane: "agent", reason: "action or current-info intent" };
  // Anything the Live lane is NOT needed for is cheap-lane material.
  if (/\b(hello|hi|thank|thanks|ok|okay|good (morning|night|evening)|what'?s the (date|time)|today'?s date|who (was|is)|what (is|are)|how (do|does)|why|meaning of|tell me about|joke|story|song)\b/i.test(t)) {
    return { lane: "fast", reason: "generic question / small talk" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Conductor: shared conversation memory across lanes.
// ---------------------------------------------------------------------------

export type { ConversationTurn } from "./types";

const MAX_TURNS = 24;

export function pushTurn(store: NyraStore, turn: ConversationTurn): void {
  store.conversation.push(turn);
  markDirty();
  if (store.conversation.length > MAX_TURNS) {
    store.conversation.splice(0, store.conversation.length - MAX_TURNS);
  }
}

/**
 * The conductor context: persona + last turns + memory + environment. Every
 * lane gets exactly this, so all models answer as the same person.
 */
export function conductorContext(store: NyraStore, lane: Lane, now = new Date()): string {
  const memory = Object.entries(store.memory)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  const turns = store.conversation
    .slice(-10)
    .map((t) => `[${t.role === "user" ? "USER" : `NYRA(${t.lane ?? lane})`}] ${t.text}`)
    .join("\n");
  const IST = now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
  return [
    `Current time: ${IST} (IST). Date: ${now.toISOString().slice(0, 10)} (${now.toLocaleDateString("en-IN", { weekday: "long", timeZone: "Asia/Kolkata" })}).`,
    memory ? `Known facts about the user:\n${memory}` : "No long-term facts stored yet.",
    turns ? `Recent conversation (shared across all your model lanes):\n${turns}` : "",
    lane === "fast"
      ? "You are in the FAST lane: answer directly from knowledge, short voice-reply, no tool calls available. If the request clearly needs an action (calling, scheduling, live data), say you will hand it to your capable side and ask the user to repeat it there — do NOT invent live data."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
