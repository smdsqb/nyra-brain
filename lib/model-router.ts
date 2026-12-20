/**
 * lib/model-router.ts — rotates across EVERY text model on the user's key.
 *
 * Free-tier quotas differ wildly per model (measured on the user's AI Studio
 * dashboard): gemini-3.6/3.8-flash 5 RPM + 20 RPD, flash-lite 15 RPM + 500
 * RPD, gemma-4 30 RPM + 14.4K RPD. One model alone chokes on real usage — so
 * the megamind runs a LADDER: try the best model, and on rate/quota errors
 * cool it down and fall to the next, coming back when its window resets.
 */

export interface ModelEntry {
  model: string;
  /** Rough quota class, for logging. */
  note: string;
}

/** Full free-tier ladder, best-answer first. Gemma last: highest volume, weakest function-calling. */
export const FULL_TEXT_LADDER: ModelEntry[] = [
  { model: "gemini-3.6-flash", note: "5 RPM / 250K TPM / 20 RPD" },
  { model: "gemini-3.8-flash", note: "5 RPM / 250K TPM / 20 RPD" },
  { model: "gemini-helium", note: "5 RPM / 250K TPM / 20 RPD" },
  { model: "gemini-4-hydrogen", note: "5 RPM / 250K TPM / 20 RPD" },
  { model: "gemini-3.5-flash-lite", note: "15 RPM / 250K TPM / 500 RPD" },
  { model: "gemini-3.1-flash-lite", note: "15 RPM / 250K TPM / 500 RPD" },
  { model: "gemini-2.5-flash-lite", note: "10 RPM / 250K TPM / 20 RPD" },
  { model: "gemma-4-31b", note: "30 RPM / 16K TPM / 14.4K RPD" },
  { model: "gemma-4-26b", note: "30 RPM / 16K TPM / 14.4K RPD" },
];

/** Function-calling-safe subset (for the agent lane: Gemma's tool support is unreliable). */
export const AGENT_LADDER: ModelEntry[] = FULL_TEXT_LADDER.filter((m) => m.model.startsWith("gemini-"));

function parseLadder(env: string | undefined, fallback: ModelEntry[]): ModelEntry[] {
  const names = env
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!names?.length) return fallback;
  return names.map((model) => fallback.find((m) => m.model === model) ?? { model, note: "env-specified" });
}

export const TEXT_LADDER = parseLadder(process.env.GEMINI_TEXT_MODELS, FULL_TEXT_LADDER);
export const AGENT_TEXT_LADDER = parseLadder(process.env.GEMINI_AGENT_MODELS, AGENT_LADDER);

// --- per-model cooldown state ----------------------------------------------
const COOLDOWN_MS = 60_000;
const cooldowns = new Map<string, number>();

export function resetRouterForTests(): void {
  cooldowns.clear();
}

/** True when the model recently threw a rate/quota error. */
export function modelCoolingDown(model: string, now = Date.now()): boolean {
  const until = cooldowns.get(model) ?? 0;
  return now < until;
}

function coolDown(model: string, now = Date.now()): void {
  cooldowns.set(model, now + COOLDOWN_MS);
}

export function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|quota|rate.?limit|resource.?exhausted|overloaded|503|model.?not.?found|not.?found|permission|denied)\b/i.test(msg);
}

export interface RouterRun<T> {
  value: T;
  model: string;
  /** Models that were cooled down / skipped before this one answered. */
  fallbacks: string[];
}

/**
 * Run `fn` against the first healthy model in `ladder`. A rate/quota/not-found
 * error (or anything `retryOn` accepts) cools that model for 60 s and the
 * next one takes over immediately.
 */
export async function runWithTextModel<T>(
  ladder: ModelEntry[],
  fn: (model: string) => Promise<T>,
  now = Date.now(),
  retryOn: (err: unknown) => boolean = isQuotaError,
): Promise<RouterRun<T>> {
  const fallbacks: string[] = [];
  let lastErr: unknown = null;
  for (const entry of ladder) {
    if (modelCoolingDown(entry.model, now)) {
      fallbacks.push(`${entry.model} (cooling)`);
      continue;
    }
    try {
      const value = await fn(entry.model);
      return { value, model: entry.model, fallbacks };
    } catch (err) {
      if (retryOn(err)) {
        coolDown(entry.model, now);
        fallbacks.push(`${entry.model} (${err instanceof Error ? err.message.slice(0, 80) : String(err).slice(0, 80)})`);
        lastErr = err;
        continue;
      }
      throw err; // non-retryable failure: a real bug, not a capacity problem
    }
  }
  throw lastErr ?? new Error("every model in the ladder is cooling down");
}
