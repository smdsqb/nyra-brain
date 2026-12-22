/**
 * lib/medicines.ts — GOVERNMENT-DATABASE medicine recognition for Nyra.
 *
 * Two layers, so "any medicine, any country" gets an authoritative answer
 * somewhere:
 *
 *  1. BUNDLED REGISTRY (public/medicines.registry.json.gz, built by
 *     scripts/build_medicine_registry.py from the U.S. NLM's RxNorm
 *     "Current Prescribable Content" monthly release — every prescribable
 *     drug product with brand names, ingredients, FDA NDC codes and pill
 *     appearance, no license required). Exact + fuzzy matching, strength
 *     verification. NOTE: it MUST live in public/ and be committed —
 *     .gitignore's data/ silently dropped the bundle from the repo once and
 *     prod degraded to live-API-only answers.
 *
 *     Loading: local file in dev/tests; in production the lambda fetches its
 *     own deployment's public asset once and caches it for process life.
 *
 *  2. LIVE GOVERNMENT APIS for anything the bundle misses — NLM RxNav REST,
 *     openFDA (drug NDC directory) and Health Canada's Drug Product
 *     Database. Free, keyless, queried server-side with tight timeouts;
 *     results are cached in-process. International INN names (paracetamol,
 *     absent from the US-only bundle) resolve here.
 *
 * Safety: the registry only ever CONFIRMS what the VLM printed. A strength
 * not in the official list is reported as a mismatch, never silently fixed.
 */

import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeDrugName, parseStrengthMg } from "./label-match";

export interface RegistryHit {
  /** Official display name as printed in the registry. */
  displayName: string;
  /** brand / generic / ingredient. */
  kind: "brand" | "generic" | "ingredient";
  /** Officially listed strengths, e.g. ["5MG", "10MG"]. */
  strengths: string[];
  /** Active ingredient names when the registry links them. */
  ingredients: string[];
  /** Which database answered. */
  source: string;
  /** true/false vs the strength printed on the label; null when unknown. */
  strengthOk: boolean | null;
  /** FDA NDC product codes when the registry has them. */
  ndc?: string[];
  /** Pill appearance per FDA SPL: imprint text, colors, shapes. */
  appearance?: { imprint?: string[]; color?: string[]; shape?: string[] };
}

interface RawEntry {
  n: string; // normalized lookup name (no strengths, no dose form)
  d: string; // display name
  k: "brand" | "generic" | "ingredient";
  s: string[];
  i: string[];
  r: string; // rxcui
  ap?: { imprint?: string[]; color?: string[]; shape?: string[] };
  ndc?: string[];
}

const REGISTRY_SOURCE = "RxNorm · U.S. National Library of Medicine (prescribable release)";
const REGISTRY_FILE = "medicines.registry.json.gz";

type Registry = { entries: RawEntry[]; byName: Map<string, number[]>; byToken: Map<string, number[]> };

let loaded: Registry | null = null;
let loadError: string | null = null;

function parseRegistry(gz: Buffer): Registry {
  const entries = JSON.parse(gunzipSync(gz).toString("utf8")) as RawEntry[];
  const byName = new Map<string, number[]>();
  const byToken = new Map<string, number[]>();
  entries.forEach((e, idx) => {
    const arr = byName.get(e.n) ?? [];
    arr.push(idx);
    byName.set(e.n, arr);
    // index the FIRST and LAST tokens — brands are matched head or tail.
    // Single letters and pure numbers are noise ("a", "5") — skip them or
    // the fuzzy pool degenerates into tens of thousands of candidates.
    const toks = e.n.split(" ");
    for (const t of [toks[0]!, toks.length > 1 ? toks[toks.length - 1]! : ""]) {
      if (t.length < 2 || /^\d+$/.test(t)) continue;
      const a = byToken.get(t) ?? [];
      a.push(idx);
      byToken.set(t, a);
    }
  });
  return { entries, byName, byToken };
}

async function loadRegistry(): Promise<Registry> {
  if (loaded) return loaded;
  const empty: Registry = { entries: [], byName: new Map(), byToken: new Map() };
  try {
    // 1) local file (dev/tests)
    const gz = readFileSync(path.join(process.cwd(), "public", REGISTRY_FILE));
    loaded = parseRegistry(gz);
    return loaded;
  } catch {
    // fall through to the public-asset fetch
  }
  try {
    // 2) this deployment's own public asset (cached for process life)
    const origin = process.env.APP_URL?.trim()
      || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "https://nyra-brain.vercel.app");
    const res = await fetch(`${origin}/${REGISTRY_FILE}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`registry fetch HTTP ${res.status}`);
    loaded = parseRegistry(Buffer.from(await res.arrayBuffer()));
    return loaded;
  } catch (err) {
    // Registry unreachable/corrupt: degrade to live-API-only recognition.
    // The reason is surfaced by parse-label via registryStats().
    loadError = err instanceof Error ? err.message : String(err);
    loaded = empty;
    return loaded;
  }
}

/** Diagnostics: how many entries are live, and why the bundle failed to load. */
export async function registryStats(): Promise<{ entries: number; error: string | null }> {
  const reg = await loadRegistry();
  return { entries: reg.entries.length, error: loadError };
}

function strengthMg(text: string): number | null {
  // registry strengths are dense ("5MG", "250MG/ML", "0.5G") — space it out
  return parseStrengthMg(text.replace(/(mg|mcg|g|ml|iu|units?)/i, " $1"));
}

/**
 * Look a medicine up in the government bundle. Returns ranked candidates
 * (exact match first). `query` is the name as printed on the label;
 * `preferredMg` (the printed strength) lifts products that officially come
 * in exactly that strength to the top.
 */
export async function lookupMedicineBundle(query: string, limit = 3, preferredMg: number | null = null): Promise<RegistryHit[]> {
  if (!query) return [];
  const reg = await loadRegistry();
  if (reg.entries.length === 0) return [];
  const q = normalizeDrugName(query);
  if (!q) return [];

  const ranked: { idx: number; score: number }[] = [];
  const pushScored = (idxs: number[], base: number) => {
    const qToks = new Set(q.split(" "));
    for (const idx of idxs) {
      const e = reg.entries[idx]!;
      const eToks = e.n.split(" ");
      const matchedToks = eToks.filter((t) => qToks.has(t));
      const overlap = matchedToks.length / Math.max(qToks.size, 1);
      // exact normalized match dominates; then token overlap; then strength
      // agreement when the label printed one; shorter names beat odd packs.
      // Fuzzy needs REAL agreement — two shared tokens minimum — or nonsense
      // queries would scrape up unrelated entries.
      if (base === 0 && (matchedToks.length < 2 || overlap < 0.5)) continue;
      let score = base * 3 + overlap;
      if (preferredMg !== null && e.s.length) {
        const match = e.s.some((st) => {
          const mg = strengthMg(st);
          return mg !== null && Math.abs(mg - preferredMg) / Math.max(mg, 1) <= 0.1;
        });
        score += match ? 1.5 : -1.5;
      }
      score += Math.max(0, 0.3 - e.d.length / 200);
      ranked.push({ idx, score });
    }
  };

  const exactIdx = reg.byName.get(q);
  if (exactIdx) pushScored(exactIdx, 10);
  if (ranked.length < limit) {
    const qToks = new Set(q.split(" "));
    const pool = new Set<number>();
    for (const t of qToks) {
      for (const idx of reg.byToken.get(t) ?? []) pool.add(idx);
    }
    const seen = new Set(ranked.map((r) => r.idx));
    pushScored([...pool].filter((idx) => !seen.has(idx)), 0);
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit).map((r) => {
    const e = reg.entries[r.idx]!;
    return {
      displayName: e.d,
      kind: e.k,
      strengths: e.s,
      ingredients: e.i,
      source: REGISTRY_SOURCE,
      strengthOk: null,
      ndc: e.ndc,
      appearance: e.ap,
    } satisfies RegistryHit;
  });
}

/**
 * Does the printed strength exist in the official list for this product?
 * ±10% (0.5 vs 0.55 rounding, "50 mg" vs "50.0 mg"). null when the registry
 * lists no parseable strengths — unknown, not a failure.
 */
export function verifyStrength(hit: RegistryHit, printedMg: number | null): boolean | null {
  if (!hit.strengths.length || printedMg === null) return null;
  let parseable = false;
  for (const s of hit.strengths) {
    const mg = strengthMg(s);
    if (mg === null) continue;
    parseable = true;
    if (Math.abs(mg - printedMg) / Math.max(mg, 1) <= 0.1) return true;
  }
  // nothing in the official list parses to a strength: UNKNOWN, not a failure
  return parseable ? false : null;
}

// ---------------------------------------------------------------------------
// Layer 2: live government APIs (server-side; tight timeouts, tiny cache)
// ---------------------------------------------------------------------------

const liveCache = new Map<string, { at: number; hits: RegistryHit[] }>();
const LIVE_TTL_MS = 10 * 60_000;

async function fetchJson<T>(url: string, ms: number): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** NLM RxNav REST: name → RxNorm id → normalized properties. */
async function rxNav(query: string): Promise<RegistryHit | null> {
  const enc = encodeURIComponent(query);
  const rui = await fetchJson<{ idGroup?: { rxnormId?: string[] } }>(
    `https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${enc}`,
    3500,
  );
  const rxcui = rui?.idGroup?.rxnormId?.[0];
  if (!rxcui) return null;
  const props = await fetchJson<{
    properties?: { name?: string; synonym?: string; tty?: string; strength?: string };
  }>(`https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}/properties.json`, 3500);
  const p = props?.properties;
  if (!p?.name) return null;
  return {
    displayName: p.name,
    kind: p.tty === "SBD" || p.tty === "BPCK" || p.tty === "GPCK" || p.tty === "BN" ? "brand" : "generic",
    strengths: p.strength ? [p.strength] : [],
    ingredients: [],
    source: "RxNav REST · U.S. National Library of Medicine",
    strengthOk: null,
  };
}

/** openFDA NDC directory: marketed products by brand/generic name. */
async function openFda(query: string): Promise<RegistryHit | null> {
  const enc = encodeURIComponent(query);
  const data = await fetchJson<{ results?: { brand_name?: string; generic_name?: string; dosage_form?: string; active_ingredients?: { name?: string; strength?: string }[] }[] }>(
    `https://api.fda.gov/drug/ndc.json?search=${enc}&limit=1`,
    3500,
  );
  const r = data?.results?.[0];
  if (!r) return null;
  return {
    displayName: r.brand_name || r.generic_name || query,
    kind: r.brand_name ? "brand" : "generic",
    strengths: (r.active_ingredients ?? []).map((a) => a.strength ?? "").filter(Boolean),
    ingredients: (r.active_ingredients ?? []).map((a) => a.name ?? "").filter(Boolean),
    source: "FDA NDC Directory (openFDA) · U.S. FDA",
    strengthOk: null,
  };
}

/** Health Canada Drug Product Database (bilingual EN/FR). */
async function healthCanada(query: string): Promise<RegistryHit | null> {
  const data = await fetchJson<{ id?: number; brand_name?: string; active_ing?: string; dosage_form?: string }[]>(
    `https://health-products.canada.ca/api/drug/drugproduct/?lang=en&type=json&brand_name=${encodeURIComponent(query)}`,
    3500,
  );
  const r = Array.isArray(data) ? data[0] : undefined;
  if (!r?.brand_name) return null;
  return {
    displayName: r.brand_name,
    kind: "brand",
    strengths: [],
    ingredients: r.active_ing ? [r.active_ing] : [],
    source: "Health Canada Drug Product Database",
    strengthOk: null,
  };
}

/**
 * Live lookup for medicines the bundle does not know (non-US brands, new
 * approvals, INN names). Chain: NLM RxNav → FDA NDC → Health Canada. Every
 * hop has a hard timeout; the whole chain answers in ≤ 8 s worst case.
 */
export async function lookupMedicineLive(query: string): Promise<RegistryHit | null> {
  const q = query.trim();
  if (!q) return null;
  const cached = liveCache.get(q.toLowerCase());
  if (cached && Date.now() - cached.at < LIVE_TTL_MS) return cached.hits[0] ?? null;
  const hit = (await rxNav(q)) ?? (await openFda(q)) ?? (await healthCanada(q));
  if (hit) liveCache.set(q.toLowerCase(), { at: Date.now(), hits: [hit] });
  if (liveCache.size > 200) liveCache.clear(); // tiny process bound
  return hit;
}

/**
 * Bundle first, live APIs on miss. The one entry point callers need.
 */
export async function identifyMedicine(query: string, printedMg: number | null = null): Promise<RegistryHit[]> {
  const bundle = await lookupMedicineBundle(query, 3, printedMg);
  if (bundle.length) return bundle;
  const live = await lookupMedicineLive(query);
  return live ? [live] : [];
}
