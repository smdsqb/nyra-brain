/**
 * lib/live-models.ts — discovers the models that ACTUALLY exist on the user's
 * key instead of guessing dashboard display names. The researched official
 * lineup (aistudio.google.com/docs/models, checked 2026-12-20):
 *
 *   Live (BidiGenerateContent): gemini-4-live (GA, Proactive Video),
 *     gemini-3.8-live, gemini-2.5-flash-native-audio-preview-12-2025
 *     (legacy, 1M TPM, shutdown 2027-03-31), gemini-live-1, duplex/translate.
 *   Text/multimodal: gemini-4-carbon / gemini-4-neon (paid tiers only),
 *     gemini-helium, gemini-4-hydrogen, gemini-3.8-flash, gemini-3.6-flash,
 *     gemini-3-flash-preview, gemini-3.5/3.1/2.5-flash-lite, gemma-4-*.
 */

import { GoogleGenAI } from "@google/genai";

export interface DiscoveredModels {
  /** Model IDs (no "models/" prefix) that support bidiGenerateContent (Live). */
  bidi: string[];
  /** Model IDs that support generateContent (text / vision lanes). */
  generateContent: string[];
}

/** Preference tiers for discovered LIVE model IDs. Lower = tried first. */
export function liveModelTier(name: string): number {
  const n = name.replace(/^models\//, "");
  if (/^gemini-\d+(\.\d+)?-live$/.test(n)) return 0; // GA numbered Live models (unlimited sessions on the user's tier)
  if (n.includes("native-audio")) return 1; // legacy native audio (1M TPM, shutdown 2027-03-31)
  if (n.includes("live")) return 2; // legacy live/duplex naming
  return 3; // anything else bidi-capable
}

/**
 * Version number of a numbered Live model for ordering: "gemini-4-live" -> 4,
 * "gemini-3.8-live" -> 3.8. Unknown shapes sort last (0).
 */
export function liveModelVersion(name: string): number {
  const m = /^gemini-(\d+(?:\.\d+)?)-live$/.exec(name.replace(/^models\//, ""));
  return m?.[1] ? parseFloat(m[1]) : 0;
}

/**
 * Sort key: tier first, then NEWEST version within the tier (4-live must lead
 * 3.8-live — alphabetical order put 3.8 first and the dashboard showed 31
 * churned sessions on the older model while 4-live sat unused), then name.
 */
export function liveModelSortKey(name: string): string {
  const v = liveModelVersion(name);
  return `${liveModelTier(name)}|${(999 - v).toFixed(3).padStart(6, "0")}|${name}`;
}

/** Preference tiers for discovered TEXT model IDs (quality-first). */
export function textModelTier(name: string): number {
  const n = name.replace(/^models\//, "");
  if (/^gemini-\d+(\.\d+)?-flash(-preview)?$/.test(n)) return 0; // full flash models: best quality
  if (/^gemini-(helium|4-hydrogen)$/.test(n)) return 1; // high-volume workhorse models
  if (/^gemini-\d+(\.\d+)?-flash-lite(-preview)?$/.test(n)) return 2; // lite models: higher RPM
  if (/^gemma-/.test(n)) return 3; // open models: highest RPM/RPD, weakest tool-calling
  return 4;
}

/**
 * Order discovered LIVE model IDs best-first. `envHint` (GEMINI_LIVE_CANDIDATES)
 * is an explicit override: keep only listed models that really exist, in env
 * order. Non-bidi models are dropped regardless.
 */
export function orderLiveCandidates(discovered: { name: string; bidi: boolean }[], envHint?: string[]): string[] {
  const bidiModels = discovered.filter((m) => m.bidi).map((m) => m.name.replace(/^models\//, ""));
  if (envHint?.length) {
    const existing = new Set(bidiModels);
    const hinted = envHint.filter((m) => existing.has(m));
    // Anything bidi-capable but NOT in the hint still trails the hint order.
    const rest = bidiModels.filter((m) => !hinted.includes(m)).sort((a, b) => liveModelSortKey(a).localeCompare(liveModelSortKey(b)));
    return [...hinted, ...rest];
  }
  return [...bidiModels].sort((a, b) => liveModelSortKey(a).localeCompare(liveModelSortKey(b)));
}

/**
 * Order discovered TEXT model IDs along `preference` (quality-first), keeping
 * ONLY ids that really exist on the key with generateContent support. Any
 * other discovered gemini/gemma text model trails the preference order, so a
 * brand-new model never goes to waste.
 */
export function orderTextCandidates(
  discovered: { name: string; generateContent: boolean }[],
  preference: string[],
  envHint?: string[],
): string[] {
  const genModels = discovered.filter((m) => m.generateContent).map((m) => m.name.replace(/^models\//, ""));
  const existing = new Set(genModels);
  // Families that support generateContent but are NOT chat/vision lanes.
  const NON_CHAT = /embed|imagen|image|tts|transcribe|translate|robotics|lyria|genie|omni|veo|nano-banana|decision|deep-research|antigravity|computer-use|aqa/i;
  let ordered: string[];
  if (envHint?.length) {
    ordered = envHint.filter((m) => existing.has(m));
  } else {
    const preferred = preference.filter((m) => existing.has(m));
    const rest = genModels
      .filter((m) => !preferred.includes(m) && /^(gemini|gemma)-/.test(m) && !NON_CHAT.test(m))
      .sort((a, b) => textModelTier(a) - textModelTier(b) || a.localeCompare(b));
    ordered = [...preferred, ...rest];
  }
  return ordered;
}

// --- discovery with a 5-minute cache ----------------------------------------
let cache: { at: number; value: DiscoveredModels } | null = null;
const CACHE_TTL_MS = 5 * 60_000;

export function resetLiveModelCacheForTests(): void {
  cache = null;
}

export function envList(env: string | undefined): string[] | undefined {
  const list = env
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list?.length ? list : undefined;
}

export async function discoverModels(apiKey: string, now = Date.now()): Promise<DiscoveredModels> {
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;
  try {
    const ai = new GoogleGenAI({ apiKey });
    const bidi: string[] = [];
    const generateContent: string[] = [];
    const pager = await ai.models.list({ config: { pageSize: 200 } });
    for await (const model of pager) {
      if (!model.name) continue;
      const actions = model.supportedActions ?? [];
      if (actions.includes("bidiGenerateContent")) bidi.push(model.name.replace(/^models\//, ""));
      if (actions.includes("generateContent")) generateContent.push(model.name.replace(/^models\//, ""));
    }
    if (!bidi.length) throw new Error("no bidiGenerateContent-capable models on this key");
    const value: DiscoveredModels = { bidi, generateContent };
    cache = { at: now, value };
    return value;
  } catch {
    // Discovery failed (network/quota) — empty result; callers fall back to
    // the researched static ladders. Short negative cache, retry soon.
    const empty: DiscoveredModels = { bidi: [], generateContent: [] };
    cache = { at: now + CACHE_TTL_MS - 30_000, value: empty };
    return empty;
  }
}

/**
 * Session rotation (the user's ask: "keep using those all models in turn,
 * don't just depend on one"). Advances once per /api/session call so each
 * new session starts the ladder at a different model; the rest follow in
 * order as fallback. Resets naturally on cold start — it is a rotation, not
 * a guarantee.
 */
let rotationCounter = 0;
export function sessionRotationCounter(): number {
  const n = rotationCounter;
  rotationCounter = (rotationCounter + 1) % 8;
  return n;
}

export interface ResolvedLiveLadder {
  candidates: string[];
  source: "discovered" | "static-fallback";
}

/**
 * The Live ladder: discovery-filtered, GA numbered models first. If discovery
 * fails, use the researched static list verbatim — every id there is an
 * OFFICIAL code string, and the client skips any that still fail to open.
 */
export async function resolveLiveModels(apiKey: string, now = Date.now()): Promise<ResolvedLiveLadder> {
  const staticFallback = envList(process.env.GEMINI_LIVE_CANDIDATES) ?? [
    "gemini-4-live", // GA, unlimited sessions on the user's tier, Proactive Video
    "gemini-3.8-live", // unlimited sessions, 65K TPM
    "gemini-2.5-flash-native-audio-preview-12-2025", // 1M TPM; legacy, shutdown 2027-03-31
    "gemini-live-1", // last resort (5 RPM / 20 sessions/day)
  ];
  const discovered = await discoverModels(apiKey, now);
  if (!discovered.bidi.length) return { candidates: staticFallback, source: "static-fallback" };
  const hint = envList(process.env.GEMINI_LIVE_CANDIDATES);
  const discoveredList = discovered.bidi.map((name) => ({ name, bidi: true }));
  return { candidates: orderLiveCandidates(discoveredList, hint).slice(0, 6), source: "discovered" };
}
