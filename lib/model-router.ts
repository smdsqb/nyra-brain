/**
 * lib/model-router.ts — rotates across EVERY text model on the user's key.
 *
 * Free-tier quotas differ wildly per model (measured on the user's AI Studio
 * dashboard): full flash models 5 RPM + 20 RPD, flash-lite 15 RPM + 500 RPD,
 * gemma-4 30 RPM + 14.4K RPD. One model alone chokes on real usage — so the
 * megamind runs LADDERS: try the best model, and on rate/quota errors cool it
 * down and fall to the next, coming back when its window resets. Ladder
 * membership is DISCOVERY-FILTERED (lib/live-models.ts): only models that
 * really exist on the key with generateContent support ever get tried.
 */

import { discoverModels, envList, orderTextCandidates } from "./live-models";

export interface ModelEntry {
  model: string;
  /** Rough quota class, for logging. */
  note: string;
}

/**
 * OFFICIAL model codes (aistudio.google.com/docs/models, 2026-12-20), quality
 * first. Discovery keeps only the ones that exist on this key.
 */
export const TEXT_PREFERENCE: string[] = [
  "gemini-3.6-flash", // 5 RPM / 250K TPM / 20 RPD
  "gemini-3.8-flash", // 5 RPM / 250K TPM / 20 RPD
  "gemini-3-flash-preview",
  "gemini-helium", // high-volume workhorse (succeeds Hydrogen)
  "gemini-4-hydrogen", // 5 RPM / 250K TPM / 20 RPD
  "gemini-3.5-flash-lite", // 15 RPM / 250K TPM / 500 RPD
  "gemini-3.1-flash-lite", // 15 RPM / 250K TPM / 500 RPD
  "gemini-2.5-flash-lite", // 10 RPM / 250K TPM / 20 RPD
  "gemma-4-31b", // 30 RPM / 16K TPM / 14.4K RPD
  "gemma-4-26b",
  "gemma-4-31b-it",
  "gemma-4-26b-it",
];

/** Function-calling-safe subset (agent lane: Gemma's tool support is unreliable). */
export const AGENT_PREFERENCE: string[] = TEXT_PREFERENCE.filter((m) => m.startsWith("gemini-"));

/** Watchman ladder: VOLUME first — gemma's 30 RPM / 14.4K RPD carry the 2 s burst cadence. */
export const WATCHMAN_PREFERENCE: string[] = [
  "gemma-4-31b",
  "gemma-4-31b-it",
  "gemma-4-26b",
  "gemma-4-26b-it",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.8-flash",
  "gemini-helium",
  "gemini-4-hydrogen",
];

const STATIC_FULL: ModelEntry[] = TEXT_PREFERENCE.map((model) => ({ model, note: "static researched ladder" }));
const STATIC_AGENT: ModelEntry[] = STATIC_FULL.filter((m) => m.model.startsWith("gemini-"));
const STATIC_WATCHMAN: ModelEntry[] = WATCHMAN_PREFERENCE.map((model) => ({ model, note: "static researched ladder" }));

function parseLadder(env: string | undefined, fallback: ModelEntry[]): ModelEntry[] {
  const names = envList(env);
  if (!names) return fallback;
  return names.map((model) => fallback.find((m) => m.model === model) ?? { model, note: "env-specified" });
}

export type LadderKind = "full" | "agent" | "watchman";

const PREF_BY_KIND: Record<LadderKind, string[]> = { full: TEXT_PREFERENCE, agent: AGENT_PREFERENCE, watchman: WATCHMAN_PREFERENCE };
const STATIC_BY_KIND: Record<LadderKind, ModelEntry[]> = { full: STATIC_FULL, agent: STATIC_AGENT, watchman: STATIC_WATCHMAN };
const ENV_BY_KIND: Record<LadderKind, string | undefined> = {
  full: process.env.GEMINI_TEXT_MODELS,
  agent: process.env.GEMINI_AGENT_MODELS,
  watchman: process.env.GEMINI_WATCHMAN_MODELS ?? process.env.GEMINI_TEXT_MODELS,
};

/**
 * Resolve the ladder for a lane: discovery-filtered (only real, text-capable
 * models on this key), ordered by the lane's preference. Falls back to the
 * static researched ladder when discovery is unavailable.
 */
export async function resolveLadder(kind: LadderKind): Promise<ModelEntry[]> {
  const envOverride = kind === "watchman" ? process.env.GEMINI_WATCHMAN_MODELS : ENV_BY_KIND[kind];
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return parseLadder(envOverride, STATIC_BY_KIND[kind]);
  try {
    const discovered = await discoverModels(apiKey);
    if (!discovered.generateContent.length) throw new Error("no generateContent models discovered");
    const ordered = orderTextCandidates(
      discovered.generateContent.map((name) => ({ name, generateContent: true })),
      PREF_BY_KIND[kind],
      envList(envOverride),
    );
    if (!ordered.length) throw new Error("no matching text models on this key");
    return ordered.map((model) => ({ model, note: "discovered" }));
  } catch {
    return parseLadder(envOverride, STATIC_BY_KIND[kind]);
  }
}

// Legacy single-lane exports (tests / simple callers). Prefer resolveLadder().
export const TEXT_LADDER = parseLadder(process.env.GEMINI_TEXT_MODELS, STATIC_FULL);
export const AGENT_TEXT_LADDER = parseLadder(process.env.GEMINI_AGENT_MODELS, STATIC_AGENT);

// --- per-model cooldown state ----------------------------------------------
const COOLDOWN_MS = 60_000;
const cooldowns = new Map<string, number>();

export function resetRouterForTests(): void {
  cooldowns.clear();
  rrCounter = 0;
}

/** True when the model recently threw a rate/quota error. */
export function modelCoolingDown(model: string, now = Date.now()): boolean {
  const until = cooldowns.get(model) ?? 0;
  return now < until;
}

function coolDown(model: string, now = Date.now(), ms = COOLDOWN_MS): void {
  cooldowns.set(model, now + ms);
}

/** A per-DAY quota exhaustion deserves a long cooldown, not a 60 s retry loop. */
export function isDailyQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /per.?day|daily|RPD|quota.*(day|exhaust)/i.test(msg);
}

export function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|quota|rate.?limit|resource.?exhausted|overloaded|503|model.?not.?found|not.?found|permission|denied)\b/i.test(msg);
}

let rrCounter = 0;

export interface RouterRun<T> {
  value: T;
  model: string;
  /** Models that were cooled down / skipped before this one answered. */
  fallbacks: string[];
}

export interface RouterOptions {
  now?: number;
  /** Errors that should cool the model down and move on (default: quota). */
  retryOn?: (err: unknown) => boolean;
  /**
   * Round-robin the starting position across requests: spreads the load
   * evenly over the ladder instead of hammering the head until it cools.
   * Essential for the watchman's 2-second burst cadence.
   */
  roundRobin?: boolean;
}

/**
 * Run `fn` against the first healthy model in `ladder`. A retryable error
 * cools that model for 60 s and the next one takes over immediately.
 */
export async function runWithTextModel<T>(
  ladder: ModelEntry[],
  fn: (model: string) => Promise<T>,
  opts: RouterOptions = {},
): Promise<RouterRun<T>> {
  const { now = Date.now(), retryOn = isQuotaError, roundRobin = false } = opts;
  const start = roundRobin ? rrCounter++ % ladder.length : 0;
  const fallbacks: string[] = [];
  let lastErr: unknown = null;
  const entryAt = (i: number): ModelEntry => ladder[(start + i) % ladder.length] as ModelEntry;
  for (let i = 0; i < ladder.length; i += 1) {
    const entry = entryAt(i);
    if (modelCoolingDown(entry.model, now)) {
      fallbacks.push(`${entry.model} (cooling)`);
      continue;
    }
    try {
      const value = await fn(entry.model);
      return { value, model: entry.model, fallbacks };
    } catch (err) {
      if (retryOn(err)) {
        coolDown(entry.model, now, isDailyQuotaError(err) ? 20 * 60_000 : COOLDOWN_MS);
        fallbacks.push(`${entry.model} (${err instanceof Error ? err.message.slice(0, 80) : String(err).slice(0, 80)})`);
        lastErr = err;
        continue;
      }
      throw err; // non-retryable failure: a real bug, not a capacity problem
    }
  }
  throw lastErr ?? new Error("every model in the ladder is cooling down");
}
