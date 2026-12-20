/**
 * lib/live-models.ts — discovers the Live-capable model IDs that ACTUALLY
 * exist on the user's key, instead of guessing dashboard display names
 * (the exact failure the user hit: "models/gemini-2.5-flash-native-audio-
 * dialog is not found for API version v1main"). models.list() returns each
 * model's supportedActions; bidiGenerateContent marks a Live model.
 */

import { GoogleGenAI } from "@google/genai";

export interface DiscoveredLiveModels {
  /** Ordered best-first: native audio (1M TPM) -> numbered Live models -> legacy. */
  candidates: string[];
  source: "discovered" | "env-fallback";
}

/** Preference tiers for discovered model IDs. Lower = tried first. */
export function liveModelTier(name: string): number {
  const n = name.replace(/^models\//, "");
  if (n.includes("native-audio")) return 0; // 1M TPM budget — the always-on camera's home
  if (/^gemini-\d+(\.\d+)?-live/.test(n)) return 1; // numbered Live models (unlimited sessions on the user's tier)
  if (n.includes("live")) return 2; // legacy live/duplex naming
  return 3; // any other bidi-capable model
}

/**
 * Order discovered model names best-first. `envHint` (GEMINI_LIVE_CANDIDATES)
 * is an explicit override: keep only listed models that really exist, in env
 * order. Non-bidi models are dropped regardless.
 */
export function orderLiveCandidates(
  discovered: { name: string; bidi: boolean }[],
  envHint?: string[],
): string[] {
  const bidiModels = discovered.filter((m) => m.bidi).map((m) => m.name.replace(/^models\//, ""));
  if (envHint?.length) {
    const existing = new Set(bidiModels);
    const hinted = envHint.filter((m) => existing.has(m));
    // Anything bidi-capable but NOT in the hint still trails the hint order.
    const rest = bidiModels.filter((m) => !hinted.includes(m)).sort((a, b) => liveModelTier(a) - liveModelTier(b) || a.localeCompare(b));
    return [...hinted, ...rest];
  }
  return [...bidiModels].sort((a, b) => liveModelTier(a) - liveModelTier(b) || a.localeCompare(b));
}

// 5-minute cache: models.list costs a request; the ladder is stable per key.
let cache: { at: number; value: DiscoveredLiveModels } | null = null;
const CACHE_TTL_MS = 5 * 60_000;

export function resetLiveModelCacheForTests(): void {
  cache = null;
}

export async function resolveLiveModels(apiKey: string, now = Date.now()): Promise<DiscoveredLiveModels> {
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;
  try {
    const ai = new GoogleGenAI({ apiKey });
    const discovered: { name: string; bidi: boolean }[] = [];
    const pager = await ai.models.list({ config: { pageSize: 200 } });
    for await (const model of pager) {
      if (!model.name) continue;
      discovered.push({ name: model.name, bidi: Boolean(model.supportedActions?.includes("bidiGenerateContent")) });
    }
    const envHint = process.env.GEMINI_LIVE_CANDIDATES?.trim()
      ? process.env.GEMINI_LIVE_CANDIDATES.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const candidates = orderLiveCandidates(discovered, envHint).slice(0, 6);
    if (!candidates.length) throw new Error("no bidiGenerateContent-capable models on this key");
    const value: DiscoveredLiveModels = { candidates, source: "discovered" };
    cache = { at: now, value };
    return value;
  } catch {
    // Discovery failed (network/quota) — fall back to the env/default ladder.
    const value: DiscoveredLiveModels = {
      candidates: (process.env.GEMINI_LIVE_CANDIDATES?.trim() ||
        "gemini-live-1")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      source: "env-fallback",
    };
    // Don't cache failures for long — retry discovery on the next mint.
    cache = { at: now + CACHE_TTL_MS - 30_000, value };
    return value;
  }
}
