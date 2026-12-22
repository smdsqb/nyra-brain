/**
 * lib/transit.ts — real TransitApp v4 client (https://api-doc.transitapp.com/v4.html).
 *
 * Base URL: https://external.transitapp.com (TRANSIT_API_URL overrides; a bare
 * origin is accepted and used as the v4 base). Auth: `apiKey` request HEADER
 * (per the OpenAPI spec securityScheme — never a query param).
 *
 * Endpoints used:
 *   GET /v4/public/search_stops?lat=&lon=&query=      -> stops near a point by name
 *   GET /v4/public/stop_departures?global_stop_ids=   -> LIVE departures per stop
 *   GET /v4/public/plan?from_...&to_...               -> journey planning (realtime)
 * All times are UNIX seconds. `is_real_time` marks live (vs schedule) items.
 */

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface ParsedTransitQuery {
  from: string | null;
  /** null for departures-style asks ("trains from Bath") — no destination named. */
  to: string | null;
}

/**
 * Parse a natural transit question.
 *   "trains from Oxford to Bath"    -> { from: "Oxford",   to: "Bath" }
 *   "trains from Bath"              -> { from: "Bath",     to: null }  (departures at Bath)
 *   "when is my bus coming"         -> { from: null,       to: "when is my bus coming" }
 * The "from X" case without a "to" was previously dropped, so the WHOLE
 * phrase went hunting for a stop literally named "trains from Bath".
 */
export function parseTransitQuery(query: string): ParsedTransitQuery {
  const t = query.trim();
  const m = /\bfrom\s+(.+?)\s+(?:to|till|until)\s+(.+)$/i.exec(t);
  if (m?.[1] && m[2]) return { from: m[1].trim(), to: m[2].trim() };
  // "train timings for Caldecott station" is a DEPARTURES ask, not a journey
  // to a place called "train timings for..." — the prod log showed the whole
  // sentence geocoded as a destination and dying there.
  const dep = /\b(?:timings?|times|schedule|departures?)\b\s*(?:buses|trains?|metros?|tubes?|ferries|services?)?\s*(?:for|at|from|of)\s+(.+)$/i.exec(t);
  if (dep?.[1]) return { from: dep[1].trim(), to: null };
  const m2 = /\bfrom\s+(.+)$/i.exec(t);
  if (m2?.[1]) return { from: m2[1].trim(), to: null };
  return { from: null, to: t };
}

/** "bus 4 from Avila Gardens" -> "4"; route-less queries -> null. */
export function preferredLineFromQuery(query: string): string | null {
  return /(?:bus|route|line|svc|service|no\.?|number)\s*#?\s*(\d{1,4}[a-z]?)\b/i.exec(query)?.[1]?.toLowerCase() ?? null;
}

/**
 * Strip question/mode filler so a stop SEARCH matches what humans mean:
 * "trains from Bath" -> "Bath", "next buses from Oxford station" ->
 * "Oxford station" (station words are KEPT — they are real stop names).
 */
export function cleanStopQuery(text: string): string {
  const cleaned = text
    // Route numbers poison geocoding: "bus 4 from Avila Gardens bus stop" is
    // about the stop, not an address that starts with a "4".
    .replace(/\b(?:bus|route|line|number|no\.?|svc|service)\s*#?\s*\d+[a-z]?\b/gi, " ")
    .replace(/\b\d{1,3}[a-z]?\b\s*(?:bus\s*)?stop\b/gi, " ")
    .replace(/\b(bus\s+)?stop\b/gi, " ")
    .replace(/\b(when|what|where)('s| is| are| do| does)?\b/gi, " ")
    .replace(/\b(next|upcoming|soon|today|now|please|coming|arriving|arrive|leaving|leave|departing|depart|due|time|times|schedule|my|the|a|an|of)\b/gi, " ")
    .replace(/\b(trains?|buses|bus|coaches?|metros?|tube|underground|trams?|ferries|ferry|transit|services?)\b/gi, " ")
    .replace(/\b(from|on|at|in|to|for)\b/gi, " ")
    .replace(/\s+([,.])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || text.trim();
}

export interface TransitOpts {
  key: string;
  base: string;
  mapsKey?: string;
  origin?: GeoPoint | null;
}

interface TaStop {
  global_stop_id?: string;
  stop_name?: string;
  distance?: number;
}

interface TaScheduleItem {
  departure_time?: number;
  scheduled_departure_time?: number;
  is_real_time?: boolean;
  is_cancelled?: boolean;
  /** Live platform override (e.g. "3") — genuinely useful for rail users. */
  rt_platform_code?: string;
}

interface TaItinerary {
  headsign?: string;
  schedule_items?: TaScheduleItem[];
}

interface TaMergedItinerary {
  /** The v4 departures shape nests items here; `itineraries` may carry headsigns. */
  schedule_items?: TaScheduleItem[];
  itineraries?: TaItinerary[];
}

interface TaRoute {
  route_short_name?: string;
  route_long_name?: string;
  route_mode_name?: string;
  /** GTFS route_type: 0 tram, 1 metro, 2 rail, 3 bus, 4 ferry, 7 coach... */
  route_type?: number;
  route_timezone?: string;
  itineraries?: TaItinerary[];
  /** v4 stop_departures wraps items here instead of `itineraries`. */
  merged_itineraries?: TaMergedItinerary[];
}

/** GTFS route_type -> human mode name (v4 often leaves route_mode_name null). */
export function routeTypeName(routeType: number | undefined): string {
  switch (routeType) {
    case 0: return "tram";
    case 1: return "metro";
    case 2: return "train";
    case 3: return "bus";
    case 4: return "ferry";
    case 5: return "cable car";
    case 6: return "gondola";
    case 7: return "coach";
    case 11: return "trolleybus";
    case 12: return "monorail";
    default: return "transit";
  }
}

export interface TaPlanLeg {
  leg_mode?: string;
  start_time?: number;
  end_time?: number;
  duration?: number;
  departures?: TaScheduleItem[];
  routes?: TaRoute[];
}

interface TaPlanItinerary {
  start_time?: number;
  end_time?: number;
  legs?: TaPlanLeg[];
}

function qs(params: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
}

export class TaRateLimitError extends Error {
  constructor(public retryAfterSeconds: number) {
    super(`API rate limit exceeded (retry after ~${retryAfterSeconds}s)`);
  }
}

async function taGet(opts: TransitOpts, path: string, params: Record<string, string | number | boolean | undefined>): Promise<unknown> {
  const url = `${opts.base.replace(/\/+$/, "")}${path}?${qs(params)}`;
  const res = await fetch(url, { headers: { apiKey: opts.key, Accept: "application/json" } });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after") ?? 0) || 60;
      throw new TaRateLimitError(retry);
    }
    throw new Error(`HTTP ${res.status} ${text}`);
  }
  return (await res.json()) as unknown;
}

// --- 429 circuit breaker + short-TTL result cache ---------------------------
// The TransitApp free tier rate-limits aggressively (the user hit HTTP 429).
// A cooldown stops us hammering a limited key on every call (Google answers
// meanwhile), and the cache keeps repeated "same journey" asks free.
let transitAppCooldownUntil = 0;
const transitCache = new Map<string, { ts: number; answer: string }>();
const TRANSIT_CACHE_TTL_MS = 120_000;
const TRANSIT_COOLDOWN_MS = 60_000;

export function resetTransitStateForTests(): void {
  transitAppCooldownUntil = 0;
  transitCache.clear();
}

function cacheKey(query: string, origin?: GeoPoint | null): string {
  const o = origin ? `${origin.lat.toFixed(2)},${origin.lng.toFixed(2)}` : "-";
  return `${query.trim().toLowerCase()}|${o}`;
}

export function transitAppCoolingDown(now = Date.now()): boolean {
  return now < transitAppCooldownUntil;
}

/**
 * Text -> coords, with a three-layer chain so resolution basically never dies:
 *   1. Places API (New) searchText  — the modern Google geocoder (projects with
 *      the new-generation APIs enabled may lack the legacy Geocoding API).
 *   2. Legacy Geocoding API         — in case the project has it switched on.
 *   3. OSM Nominatim                — keyless, always available safety net.
 */
export async function geocodeText(text: string, mapsKey?: string): Promise<GeoPoint | null> {
  if (!text) return null;
  if (mapsKey) {
    // 1) Places API (New)
    try {
      const res = await fetch("https://places.googleapis.com/v3/places:searchText", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": mapsKey, "X-Goog-FieldMask": "places.location,places.displayName" },
        body: JSON.stringify({ textQuery: text, maxResultCount: 1 }),
      });
      const json = (await res.json()) as { places?: { location?: { latitude?: number; longitude?: number } }[] };
      const loc = json.places?.[0]?.location;
      if (typeof loc?.latitude === "number" && typeof loc?.longitude === "number") return { lat: loc.latitude, lng: loc.longitude };
    } catch {
      /* fall through to the next layer */
    }
    // 2) Legacy Geocoding API
    try {
      const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(text)}&key=${mapsKey}`;
      const res = await fetch(url);
      const json = (await res.json()) as { status?: string; results?: { geometry?: { location?: { lat?: number; lng?: number } } }[] };
      const loc = json.status === "OK" ? json.results?.[0]?.geometry?.location : null;
      if (loc && typeof loc.lat === "number" && typeof loc.lng === "number") return { lat: loc.lat, lng: loc.lng };
    } catch {
      /* fall through to Nominatim */
    }
  }
  // 3) OSM Nominatim — keyless safety net (fair use: 1 req/s; queries are rare).
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(text)}&format=json&limit=1`;
    const res = await fetch(url, { headers: { "User-Agent": "nyra-brain (assistant for elderly users)" } });
    if (res.ok) {
      const json = (await res.json()) as { lat?: string; lon?: string }[];
      const hit = json[0];
      if (hit?.lat && hit?.lon) return { lat: parseFloat(hit.lat), lng: parseFloat(hit.lon) };
    }
  } catch {
    /* all layers failed */
  }
  return null;
}

/** Google Routes API waypoint: `address` is a SCALAR string in the schema, not an object. */
export function buildWaypoint(w: { coords?: GeoPoint | null; text: string }): Record<string, unknown> {
  return w.coords
    ? { location: { latLng: { latitude: w.coords.lat, longitude: w.coords.lng } } }
    : { address: w.text };
}

/** Search TransitApp stops by name near an anchor point. */
async function searchStops(opts: TransitOpts, query: string, anchor: GeoPoint | null): Promise<TaStop[]> {
  if (!anchor) return [];
  // VERIFIED against the live v4 API (2026-12-20): the response is
  // {"results": [...]} — the old code read "stops" and always saw none.
  const json = (await taGet(opts, "/v4/public/search_stops", {
    lat: anchor.lat.toFixed(6),
    lon: anchor.lng.toFixed(6),
    query,
    max_num_results: 5,
  })) as { results?: TaStop[]; stops?: TaStop[] } | TaStop[];
  const jsonAny = json as { results?: TaStop[]; stops?: TaStop[] };
  const stops = Array.isArray(json) ? json : (jsonAny.results ?? jsonAny.stops ?? []);
  return stops.filter((st) => st.global_stop_id);
}

/** Live departures for one stop, formatted senior-calm. TZ-relative (in X min) so no timezone math needed. */
export function formatDepartures(stopName: string, routesRaw: TaRoute[], now = Date.now()): string {
  // v4 nests times in merged_itineraries[]; normalize once, here, so every
  // caller (route + tests) gets the same behavior.
  const routes = routesRaw.map((r) => ({
    ...r,
    itineraries:
      r.itineraries ??
      (r.merged_itineraries ?? []).map((m) => ({
        headsign: m.itineraries?.[0]?.headsign,
        schedule_items: m.schedule_items ?? [],
      })),
  }));
  const rows: string[] = [];
  // GTFS includes every future trip: without a horizon the board once said
  // "in 12149 min" (the first service 8 days out). Anything past 12 h is
  // noise, and anything past 90 min reads better as a clock time.
  const HORIZON_MS = 12 * 60 * 60 * 1000;
  for (const r of routes.slice(0, 6)) {
    const line = r.route_short_name ?? r.route_long_name ?? "route";
    const mode = r.route_mode_name ?? routeTypeName(r.route_type);
    for (const it of r.itineraries ?? []) {
      const dep = (it.schedule_items ?? [])
        .filter((s) => !s.is_cancelled)
        .map((s) => s.departure_time ?? s.scheduled_departure_time)
        .filter((t): t is number => typeof t === "number" && t * 1000 <= now + HORIZON_MS)
        .sort((a, b) => a - b)[0];
      if (dep === undefined) continue;
      const m = Math.max(0, Math.round((dep * 1000 - now) / 60000));
      const when = m <= 90 ? `in ${m} min` : `at ${new Date(dep * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      const live = (it.schedule_items ?? []).some((s) => s.is_real_time && (s.departure_time ?? s.scheduled_departure_time) === dep);
      const depItem = (it.schedule_items ?? []).find((s) => (s.departure_time ?? s.scheduled_departure_time) === dep);
      const platform = depItem?.rt_platform_code ? `, platform ${depItem.rt_platform_code}` : "";
      rows.push(`${mode} ${line} to ${it.headsign ?? "?"}: ${when}${platform}${live ? " (live)" : " (scheduled)"}`);
      break; // first departure per route is enough
    }
    if (rows.length >= 4) break;
  }
  if (rows.length === 0) return `No upcoming departures found for ${stopName}.`;
  return `At ${stopName}: ${rows.slice(0, 4).join("; ")}.`;
}

// ---------------------------------------------------------------------------
// THIRD-LAYER stop departures: HERE Public Transit + Transitland v2.
// Neither is reachable keyless (Transitland answers Unauthorized; HERE needs
// a freemium key), so each occupies an env slot and is used when set.
// Coverage overlaps TransitApp (UK/EU/NA) and EXTENDS it (HERE/Transitland
// ingest many Asian networks — Singapore's LTA, Indian state carriers — that
// TransitApp does not). Free keys: developer.here.com (250k tx/month),
// transit.land (register -> API key). No key set -> the layer reports itself
// absent; nothing is invented.
// ---------------------------------------------------------------------------

export interface ThirdPartyDeparture {
  mode: string;
  line: string;
  headsign: string | null;
  /** ISO 8601 departure instant. */
  time: string | null;
  platform: string | null;
}

export function formatThirdPartyDepartures(stopName: string, deps: ThirdPartyDeparture[], now = Date.now(), preferredLine?: string | null): string {
  const HORIZON_MS = 12 * 60 * 60 * 1000;
  const rows: string[] = [];
  const wanted = preferredLine?.toLowerCase().replace(/\s/g, "") ?? null;
  const seen = new Set<string>();
  let matchedWanted = false;
  for (const d of deps) {
    if (rows.length >= 4) break;
    const ms = d.time ? Date.parse(d.time) : NaN;
    if (Number.isNaN(ms) || ms < now - 60_000 || ms > now + HORIZON_MS) continue;
    const key = `${d.line}|${d.headsign ?? ""}|${d.time}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const m = Math.max(0, Math.round((ms - now) / 60000));
    const when = m <= 90 ? `in ${m} min` : `at ${new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    const row = `${d.mode} ${d.line}${d.headsign ? ` to ${d.headsign}` : ""}: ${when}${d.platform ? `, platform ${d.platform}` : ""}`;
    // The route the user asked for floats to the front; everything else follows.
    if (wanted && d.line.toLowerCase().replace(/\s/g, "") === wanted) {
      rows.unshift(row);
      matchedWanted = true;
    } else {
      rows.push(row);
    }
  }
  if (rows.length === 0) return `No upcoming departures found for ${stopName} in the next 12 hours.`;
  const note = wanted && !matchedWanted
    ? ` Route ${preferredLine} is not at this stop within the next hour — here is what leaves instead.`
    : "";
  return `At ${stopName}: ${rows.slice(0, 4).join("; ")}.${note}`;
}

interface HereDeparturesResponse {
  places?: {
    place?: { name?: string };
    departures?: {
      time?: string;
      headsign?: string;
      platform?: string;
      transport?: { mode?: string; shortName?: string; name?: string };
    }[];
  }[];
}

export function parseHereDepartures(json: HereDeparturesResponse): ThirdPartyDeparture[] {
  const out: ThirdPartyDeparture[] = [];
  for (const place of json.places ?? []) {
    for (const d of place.departures ?? []) {
      out.push({
        mode: (d.transport?.mode ?? "transit").toLowerCase(),
        line: d.transport?.shortName ?? d.transport?.name ?? "route",
        headsign: d.headsign ?? null,
        time: d.time ?? null,
        platform: d.platform ?? null,
      });
    }
  }
  return out;
}

/**
 * Transitland v2 REST — shapes verified against the official OpenAPI schema
 * (https://transit.land/api/v2/rest/openapi.json). Departures live at
 * /rest/stops/{onestop_id}/departures (NOT /rest/departures — that 404s with
 * a valid key, caught in the 13:55 log). Real-time surfaces as
 * departure.estimated_utc (with delay/uncertainty/schedule_relationship).
 */
interface TransitlandStopTime {
  scheduled_utc?: string;
  scheduled_local?: string;
  estimated_utc?: string;
  estimated_local?: string;
  estimated_delay?: number;
  delay?: number;
  uncertainty?: number;
}

interface TransitlandDeparturesResponse {
  stops?: {
    onestop_id?: string;
    stop_name?: string;
    platform_code?: string;
    stop_timezone?: string;
    departures?: {
      departure_time?: string;
      service_date?: string;
      stop_headsign?: string;
      schedule_relationship?: string;
      departure?: TransitlandStopTime;
      trip?: {
        trip_headsign?: string;
        route_onestop_id?: string;
        route?: { route_short_name?: string; route_long_name?: string };
      };
    }[];
  }[];
}

/** GTFS "HH:MM:SS" (may exceed 24h) + service date + IANA timezone -> ISO instant. */
export function transitlandGtfsToIso(hhmmss: string, serviceDate: string, timezone?: string): string | null {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(hhmmss);
  if (!m || !/^(\d{4})-(\d{2})-(\d{2})/.exec(serviceDate) || !timezone) return null;
  const dayShift = Math.floor(parseInt(m[1] ?? "0", 10) / 24);
  const hour = parseInt(m[1] ?? "0", 10) % 24;
  const [, y, mo, d] = /^(\d{4})-(\d{2})-(\d{2})/.exec(serviceDate) ?? [];
  try {
    // Interpret the GTFS wall-clock time as-if-UTC, then subtract the local
    // offset to land on the true instant. Two passes handle DST edges: the
    // offset is re-read AT the resulting instant and corrected if it moved.
    const wallAsUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), hour, Number(m[2]), Number(m[3]));
    const off = tzOffsetMinutes(timezone, new Date(wallAsUtc));
    let instant = wallAsUtc - off * 60_000;
    const off2 = tzOffsetMinutes(timezone, new Date(instant));
    if (off2 !== off) instant = wallAsUtc - off2 * 60_000;
    instant += dayShift * 86_400_000;
    return new Date(instant).toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    return null;
  }
}

function tzOffsetMinutes(timezone: string, instant: Date): number {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const parts: Record<string, string> = {};
    for (const p of dtf.formatToParts(instant)) parts[p.type] = p.value;
    const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
    return Math.round((asUtc - instant.getTime()) / 60_000);
  } catch {
    return 0;
  }
}

export function parseTransitlandDepartures(json: TransitlandDeparturesResponse): ThirdPartyDeparture[] {
  const out: ThirdPartyDeparture[] = [];
  for (const stop of json.stops ?? []) {
    for (const d of stop.departures ?? []) {
      const isCanceled = d.schedule_relationship === "CANCELED" || d.schedule_relationship === "SKIPPED";
      if (isCanceled) continue;
      // Real-time instant when the feed publishes one, scheduled otherwise.
      const time = d.departure?.estimated_utc ?? d.departure?.scheduled_utc
        ?? transitlandGtfsToIso(d.departure_time ?? "", d.service_date ?? "", stop.stop_timezone);
      const live = Boolean(d.departure?.estimated_utc) || Boolean(d.schedule_relationship);
      out.push({
        mode: "transit",
        line: d.trip?.route?.route_short_name ?? d.trip?.route?.route_long_name
          ?? d.trip?.route_onestop_id?.split(":").pop() ?? "route",
        headsign: d.trip?.trip_headsign ?? d.stop_headsign ?? null,
        time,
        platform: stop.platform_code ?? null,
      });
    }
  }
  return out;
}

/** Locate the stop an anchor should resolve to: geocode the cleaned text (Maps key, else Nominatim), device origin as fallback. */
export async function resolveStopAnchor(
  query: string,
  origin: GeoPoint | null,
  notes: string[],
  mapsKey?: string,
): Promise<{ anchor: GeoPoint; stopText: string } | null> {
  const stopText = cleanStopQuery(query);
  const anchor = (await geocodeText(stopText, mapsKey)) ?? origin;
  if (!anchor) {
    notes.push(`could not locate "${stopText}" and no device location either`);
    return null;
  }
  return { anchor, stopText };
}

/** Transitland v2 stop departures for an anchor. Null = key unset / no data (reason appended to notes). */
export async function transitlandDepartures(
  anchor: GeoPoint,
  stopText: string,
  notes: string[],
  preferredLine?: string | null,
): Promise<string | null> {
  const tlKey = process.env.TRANSITLAND_API_KEY?.trim();
  if (!tlKey) {
    notes.push("transitland skipped: TRANSITLAND_API_KEY not set (free key: transit.land)");
    return null;
  }
  try {
    const stopsUrl = `https://transit.land/api/v2/rest/stops?lat=${anchor.lat.toFixed(6)}&lon=${anchor.lng.toFixed(6)}&radius=400&limit=5&apikey=${encodeURIComponent(tlKey)}`;
    const stopsRes = await fetch(stopsUrl, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(4000) });
    const stopsJson = (await stopsRes.json().catch(() => ({}))) as TransitlandDeparturesResponse & { error?: string };
    const stops = (stopsJson.stops ?? []).filter((st) => st.onestop_id);
    if (!stopsRes.ok || stops.length === 0) {
      notes.push(`transitland stops: HTTP ${stopsRes.status} ${stopsJson.error ?? "no stop within 400 m"}`);
      return null;
    }
    // Prefer a stop whose name echoes the query (e.g. "Avila Gardens"),
    // otherwise the closest match Transitland returned first.
    const qWords = stopText.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
    const stop = stops.find((st) => {
      const name = (st.stop_name ?? "").toLowerCase();
      return qWords.some((w) => name.includes(w)) || qWords.some((w) => w.includes(name) && name.length > 3);
    }) ?? stops[0]!;
    const depUrl = `https://transit.land/api/v2/rest/stops/${encodeURIComponent(stop.onestop_id!)}/departures?next=3600&limit=12&apikey=${encodeURIComponent(tlKey)}`;
    const depRes = await fetch(depUrl, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(4000) });
    const depJson = (await depRes.json().catch(() => ({}))) as TransitlandDeparturesResponse & { error?: string };
    if (!depRes.ok) {
      notes.push(`transitland departures: HTTP ${depRes.status} ${JSON.stringify(depJson).slice(0, 120)}`);
      return null;
    }
    const text = formatThirdPartyDepartures(stop.stop_name ?? stopText, parseTransitlandDepartures(depJson), Date.now(), preferredLine);
    if (!text.startsWith("No upcoming")) return text;
    notes.push(`transitland: stop "${stop.stop_name ?? stop.onestop_id}" answered but nothing departs within 12 h`);
  } catch (err) {
    notes.push(`transitland failed: ${err instanceof Error ? err.message : String(err).slice(0, 120)}`);
  }
  return null;
}

/**
 * Transitland Interline Routing Platform (/api/v2/routing/otp/plan) — the
 * journey planner the owner asked for ("transit land can do bus/train routing
 * too"). OpenAPI-verified: fromPlace/toPlace are lat,lon; itineraries[].legs[]
 * carry mode/routeShortName/headsign/startTime/realTime. Transit itineraries
 * are US-focused — outside coverage it returns none and we fall through.
 */
interface TransitlandPlanResponse {
  plan?: {
    itineraries?: {
      startTime?: number;
      endTime?: number;
      duration?: number;
      walkDistance?: number;
      legs?: {
        mode?: string;
        transitLeg?: boolean;
        routeShortName?: string;
        routeLongName?: string;
        headsign?: string;
        startTime?: number;
        endTime?: number;
        duration?: number;
        realTime?: boolean;
        distance?: number;
        from?: { name?: string };
        to?: { name?: string };
      }[];
    }[];
  };
  error?: string;
}

export async function transitlandRouting(
  from: GeoPoint,
  to: GeoPoint,
  notes: string[],
): Promise<string | null> {
  const tlKey = process.env.TRANSITLAND_API_KEY?.trim();
  if (!tlKey) {
    notes.push("transitland routing skipped: TRANSITLAND_API_KEY not set");
    return null;
  }
  try {
    const url =
      `https://transit.land/api/v2/routing/otp/plan?fromPlace=${from.lat.toFixed(6)},${from.lng.toFixed(6)}` +
      `&toPlace=${to.lat.toFixed(6)},${to.lng.toFixed(6)}&maxItineraries=2&apikey=${encodeURIComponent(tlKey)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
    const json = (await res.json().catch(() => ({}))) as TransitlandPlanResponse;
    if (!res.ok) {
      notes.push(`transitland routing: HTTP ${res.status} ${json.error ?? ""}`.trim().slice(0, 200));
      return null;
    }
    const its = json.plan?.itineraries ?? [];
    if (its.length === 0) {
      notes.push("transitland routing: no itineraries (region likely outside transit coverage)");
      return null;
    }
    const now = Date.now();
    const parts: string[] = [];
    for (const it of its.slice(0, 2)) {
      const legs = (it.legs ?? []).filter((l) => l.transitLeg);
      if (legs.length === 0) continue;
      const totalMin = it.duration ? Math.round(it.duration / 60) : null;
      const depMs = it.startTime ?? legs[0]?.startTime;
      const depBit = depMs ? relDeparture(depMs, now) : "";
      const chain = legs
        .slice(0, 3)
        .map((l) => {
          const name = l.routeShortName ?? l.routeLongName ?? l.mode ?? "route";
          const to = l.to?.name ?? l.headsign ?? "";
          return `${l.mode === "WALK" ? "walk" : "ride"} ${name}${to ? ` to ${to}` : ""}`;
        })
        .join(", then ");
      const walkBit = it.walkDistance ? ` (${Math.round(it.walkDistance)} m walking)` : "";
      const liveBit = legs.some((l) => l.realTime) ? " — live" : "";
      parts.push(`about ${totalMin ?? "?"} min${walkBit}: ${chain}${liveBit}${depBit ? `, departing ${depBit}` : ""}`);
    }
    if (parts.length === 0) {
      notes.push("transitland routing: itineraries contained no transit legs");
      return null;
    }
    return parts.join(" · or · ");
  } catch (err) {
    notes.push(`transitland routing failed: ${err instanceof Error ? err.message : String(err).slice(0, 120)}`);
  }
  return null;
}

function relDeparture(depMs: number, now: number): string {
  const m = Math.round((depMs - now) / 60_000);
  if (m <= 0) return "now";
  if (m <= 90) return `in ${m} min`;
  return `at ${new Date(depMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** HERE Public Transit v8 departures for an anchor. Null = key unset / no data. */
export async function hereDepartures(
  anchor: GeoPoint,
  stopText: string,
  notes: string[],
  preferredLine?: string | null,
): Promise<string | null> {
  const hereKey = process.env.HERE_API_KEY?.trim();
  if (!hereKey) {
    notes.push("HERE skipped: HERE_API_KEY not set (free key: developer.here.com)");
    return null;
  }
  try {
    const url = `https://transit.hereapi.com/v8/departures?in=${anchor.lat.toFixed(6)},${anchor.lng.toFixed(6)};r=250&return=time,headsign,platform,transport&apiKey=${encodeURIComponent(hereKey)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    const json = (await res.json().catch(() => ({}))) as HereDeparturesResponse & { title?: string; error?: string };
    if (!res.ok) {
      notes.push(`HERE departures: HTTP ${res.status} ${json.error ?? json.title ?? ""}`.trim().slice(0, 200));
      return null;
    }
    const placeName = json.places?.[0]?.place?.name ?? stopText;
    const text = formatThirdPartyDepartures(placeName, parseHereDepartures(json), Date.now(), preferredLine);
    if (!text.startsWith("No upcoming")) return text;
    notes.push("HERE: answered but nothing departs within 12 h");
  } catch (err) {
    notes.push(`HERE failed: ${err instanceof Error ? err.message : String(err).slice(0, 120)}`);
  }
  return null;
}

/** Journey plan (from -> to), formatted as one calm sentence chain. Relative departures, absolute durations. */
export function formatPlan(it: TaPlanItinerary, now = Date.now()): string {
  const legs = it.legs ?? [];
  const transitLegs = legs.filter((l) => l.leg_mode === "transit");
  const walkMins = Math.round(legs.filter((l) => l.leg_mode === "walk").reduce((acc, l) => acc + (l.duration ?? 0), 0) / 60);
  const parts: string[] = [];
  const firstDep = transitLegs[0]?.start_time ?? it.start_time;
  if (typeof firstDep === "number") {
    const m = Math.max(0, Math.round((firstDep * 1000 - now) / 60000));
    parts.push(`Leaves in about ${m} min`);
  }
  const total = Math.round(((it.end_time ?? 0) - (it.start_time ?? 0)) / 60);
  if (total > 0) parts.push(`about ${total} min door to door`);
  for (const leg of transitLegs) {
    const route = leg.routes?.[0];
    const line = route?.route_short_name ?? route?.route_long_name ?? "transit";
    const mode = route?.route_mode_name ?? routeTypeName(route?.route_type);
    const dep = (leg.departures ?? []).map((d) => d.departure_time ?? d.scheduled_departure_time).find((t) => typeof t === "number");
    const depItem = (leg.departures ?? []).find((d) => (d.departure_time ?? d.scheduled_departure_time) === dep);
    const head = route?.itineraries?.[0]?.headsign;
    const depPart = typeof dep === "number" ? `departs in ${Math.max(0, Math.round((dep * 1000 - now) / 60000))} min${depItem?.is_real_time ? " (live)" : ""}` : "departs soon";
    const platform = depItem?.rt_platform_code ? `, platform ${depItem.rt_platform_code}` : "";
    parts.push(`${mode} ${line}${head ? ` towards ${head}` : ""} (${depPart}${platform}, ${Math.round((leg.duration ?? 0) / 60)} min ride)`);
  }
  if (walkMins > 2) parts.push(`plus about ${walkMins} min walking`);
  if (transitLegs.length > 1) parts.push(`${transitLegs.length - 1} transfer${transitLegs.length > 2 ? "s" : ""}`);
  return parts.length ? `${parts.join("; ")}.` : "No itinerary details found.";
}

// ---------------------------------------------------------------------------
// TransitApp strategies
// ---------------------------------------------------------------------------

/** Journey "from X to Y": resolve ends as stops first (search), fall back to geocoded coords. */
async function transitAppPlan(opts: TransitOpts, from: string, to: string, notes: string[]): Promise<string | null> {
  // Geocode each end independently. The EXPLICIT "from" in the user's words
  // always beats the device origin: the user saying "from Caldecott to
  // Tampines East" while the device is in Oxford must plan from Caldecott
  // (Singapore), not from Oxford. Device origin is only a fallback when the
  // stated origin cannot be geocoded.
  const fromCoords = (await geocodeText(from, opts.mapsKey)) ?? opts.origin ?? null;
  const [fromStop, toStop] = await Promise.all([
    searchStops(opts, from, fromCoords).catch((err) => {
      // A rate limit must trip the breaker, not be swallowed as a search miss.
      if (err instanceof TaRateLimitError) throw err;
      notes.push(`from stop search failed: ${err instanceof Error ? err.message : String(err)}`);
      return [] as TaStop[];
    }),
    searchStops(opts, to, await geocodeText(to, opts.mapsKey)).catch((err) => {
      if (err instanceof TaRateLimitError) throw err;
      notes.push(`to stop search failed: ${err instanceof Error ? err.message : String(err)}`);
      return [] as TaStop[];
    }),
  ]);
  if (fromStop[0]) notes.push(`from-stop "${fromStop[0].stop_name}"`);
  if (toStop[0]) notes.push(`to-stop "${toStop[0].stop_name}"`);

  const params: Record<string, string | number | undefined> = {};
  if (fromStop[0]?.global_stop_id) params.from_global_stop_id = fromStop[0].global_stop_id;
  else {
    if (!fromCoords) {
      notes.push(`cannot locate origin "${from}"`);
      return null;
    }
    params.from_lat = fromCoords.lat.toFixed(6);
    params.from_lon = fromCoords.lng.toFixed(6);
  }
  if (toStop[0]?.global_stop_id) params.to_global_stop_id = toStop[0].global_stop_id;
  else {
    const toCoords = await geocodeText(to, opts.mapsKey);
    if (!toCoords) {
      notes.push(`cannot locate destination "${to}"`);
      return null;
    }
    params.to_lat = toCoords.lat.toFixed(6);
    params.to_lon = toCoords.lng.toFixed(6);
  }

  // VERIFIED against the live v4 API (2026-12-20): the plan response is
  // {"results": [<itinerary>...]} — "itineraries" was the v3-era key, so the
  // old code threw away perfectly good journeys (Oxford -> Bath Spa, live).
  const json = (await taGet(opts, "/v4/public/plan", { ...params, should_update_realtime: true, num_result: 1 })) as { results?: TaPlanItinerary[]; itineraries?: TaPlanItinerary[] };
  const it = json.results?.[0] ?? json.itineraries?.[0];
  if (!it) {
    notes.push("TransitApp plan returned no itineraries");
    return null;
  }
  return formatPlan(it);
}

/** Departures-only query ("when is the next bus"): search the stop, read live departures. */
async function transitAppDepartures(opts: TransitOpts, query: string, notes: string[]): Promise<string | null> {
  // "trains from Bath" names a PLACE: anchor on the place itself (geocode
  // first), device origin only as fallback. The search text is cleaned so
  // mode/question filler does not poison the stop match.
  const stopText = cleanStopQuery(query);
  const anchor = (await geocodeText(stopText, opts.mapsKey)) ?? opts.origin ?? null;
  if (!anchor) {
    notes.push("no anchor point: could not geocode the stop name and no device location");
    return null;
  }
  const stops = await searchStops(opts, stopText, anchor);
  const stop = stops[0];
  if (!stop?.global_stop_id) {
    notes.push(`no stop matching "${query}" near the anchor`);
    return null;
  }
  // VERIFIED against the live v4 API (2026-12-20): the response is
  // {"route_departures": [...]} and each route keeps its times inside
  // merged_itineraries[].schedule_items — "routes"/"itineraries" were both
  // wrong, so live departures never parsed either.
  const json = (await taGet(opts, "/v4/public/stop_departures", {
    global_stop_ids: stop.global_stop_id,
    should_update_realtime: true,
    max_num_departures: 6,
  })) as { route_departures?: TaRoute[]; routes?: TaRoute[] };
  const routes = json.route_departures ?? json.routes ?? [];
  return formatDepartures(stop.stop_name ?? query, routes);
}

// ---------------------------------------------------------------------------
// Google Routes API (New) fallback — the legacy Directions JSON API is being
// deprecated and is NOT enabled on the user's project (REQUEST_DENIED).
// ---------------------------------------------------------------------------

/**
 * google.type.DateTime in REST JSON (Routes API returns times as components,
 * NOT as ISO strings — the old parser looked for leg-level ISO strings under
 * field paths that do not exist, which is what tripped "invalid argument").
 */
interface GoogleDateTime {
  year?: number;
  month?: number;
  day?: number;
  hours?: number;
  minutes?: number;
  seconds?: number;
  /** google.protobuf.Duration in REST, e.g. "3600s". */
  utcOffset?: string;
  timeZone?: string;
}

export function googleDateTimeToMs(dt?: GoogleDateTime): number | null {
  if (!dt || typeof dt.year !== "number" || typeof dt.month !== "number" || typeof dt.day !== "number") return null;
  let ms = Date.UTC(dt.year, dt.month - 1, dt.day, dt.hours ?? 0, dt.minutes ?? 0, dt.seconds ?? 0);
  if (dt.utcOffset) {
    const off = parseFloat(String(dt.utcOffset));
    if (!Number.isNaN(off)) ms -= off * 1000;
  }
  return ms;
}

interface RoutesApiResponse {
  routes?: {
    legs?: {
      /** REST duration, e.g. "1800s" — the journey's door-to-door time. */
      duration?: string;
      steps?: {
        transitDetails?: {
          stopDetails?: {
            departureStop?: { name?: string };
            arrivalStop?: { name?: string };
            departureTime?: GoogleDateTime;
            arrivalTime?: GoogleDateTime;
          };
          headsign?: string;
          stopCount?: number;
          transitLine?: { name?: string; nameShort?: string; vehicle?: { type?: string } };
        };
      }[];
    }[];
  }[];
  error?: { message?: string; details?: unknown[] };
}

export async function routesApiTransit(
  mapsKey: string,
  origin: { coords?: GeoPoint | null; text: string },
  destination: { coords?: GeoPoint | null; text: string },
): Promise<{ answer: string | null; note: string }> {
  try {
    // MASK: only paths that exist in the response schema. "routes.legs.
    // departureTime/arrivalTime" DO NOT exist on RouteLeg (times live under
    // steps.transitDetails.stopDetails) — a mask naming nonexistent fields is
    // EXACTLY what produced Google's 400 "Request contains an invalid
    // argument" on every request since the fallback was added.
    // VERIFIED against the schema: RouteLeg has `duration` and
    // `steps.transitDetails`; RouteLegLocalizedValues has NO time fields
    // (distance/duration/staticDuration only) — putting time paths there
    // 400s with fieldViolations (caught in the 13:33 log). No leg-level
    // schedule time exists in the API; stopDetails times + duration only.
    const FIELD_MASK = "routes.legs.steps.transitDetails,routes.legs.duration";
    const call = (body: Record<string, unknown>): Promise<Response> =>
      fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": mapsKey,
          "X-Goog-FieldMask": FIELD_MASK,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000), // the Live model waits on us
      });
    const full = {
      origin: buildWaypoint(origin),
      destination: buildWaypoint(destination),
      travelMode: "TRANSIT",
      computeAlternativeRoutes: false,
      // NO departureTime: Routes treats TRANSIT as TRAFFIC_UNAWARE and 400s
      // every request that carries one ("Timestamp cannot be set for
      // TRAFFIC_UNAWARE routing mode." — caught in the 14:34 log). Transit
      // schedules come from the transit data itself.
    };
    let res = await call(full);
    // TRANSIT is pickier than DRIVE: optional fields we add can be the
    // "invalid argument". Retry with the minimal valid body before giving up.
    if (!res.ok && res.status === 400) {
      res = await call({ origin: full.origin, destination: full.destination, travelMode: "TRANSIT" });
    }
    const json = (await res.json().catch(() => ({}))) as RoutesApiResponse;
    const leg = json.routes?.[0]?.legs?.[0];
    const tds = (leg?.steps ?? []).map((st) => st.transitDetails).filter((td): td is NonNullable<typeof td> => Boolean(td));
    if (!res.ok || tds.length === 0) {
      const err = json.error;
      const detail = err?.details ? ` ${JSON.stringify(err.details).slice(0, 160)}` : "";
      const msg = err?.message ?? `HTTP ${res.status}`;
      return { answer: null, note: `Routes API (new): ${`${msg}${detail}`.slice(0, 300)}` };
    }
    // First transit step's departure -> journey departure; last one's arrival -> journey arrival.
    const first = tds[0]!;
    const last = tds[tds.length - 1]!;
    // Some networks (Singapore's among them) publish no real-time component,
    // so stopDetails times can be absent — the journey duration is then the
    // honest fallback ("about 45 min door to door").
    const depMs = googleDateTimeToMs(first.stopDetails?.departureTime);
    const arrMs = googleDateTimeToMs(last.stopDetails?.arrivalTime);
    const legDurationS = /^([\d.]+)s$/.exec(leg?.duration ?? "")?.[1];
    const line = first.transitLine?.nameShort ?? first.transitLine?.name ?? "transit";
    const depIn = depMs !== null ? Math.max(0, Math.round((depMs - Date.now()) / 60000)) : null;
    const arrTz = last.stopDetails?.arrivalTime?.timeZone;
    const arrStr = (() => {
      if (arrMs === null) return null;
      try {
        return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, ...(arrTz ? { timeZone: arrTz } : {}) }).format(new Date(arrMs));
      } catch {
        return new Date(arrMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      }
    })();
    const parts = [
      `${first.transitLine?.vehicle?.type ?? "Transit"} ${line}${first.headsign ? ` towards ${first.headsign}` : ""}`,
      depIn !== null ? `departs in about ${depIn} min` : null,
      first.stopDetails?.departureStop?.name ? `from ${first.stopDetails.departureStop.name}` : null,
      arrStr ? `arrive about ${arrStr}${arrTz ? ` (${arrTz.split("/").pop()?.replace(/_/g, " ")} time)` : ""}` : null,
      legDurationS ? `about ${Math.max(1, Math.round(parseFloat(legDurationS) / 60))} min door to door` : null,
      depMs === null && arrMs === null && !legDurationS ? "timings unavailable for this network right now" : null,
    ].filter(Boolean);
    return { answer: `${parts.join(", ")}.`, note: "Routes API (new)" };
  } catch (err) {
    return { answer: null, note: `Routes API request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}


/**
 * Full TransitApp attempt for a natural-language transit question.
 * Returns null when TransitApp cannot answer (caller falls back / reports).
 */
export async function transitAppAnswer(query: string, opts: TransitOpts, notes: string[]): Promise<string | null> {
  // Same journey within 2 minutes? Serve from cache without spending quota.
  const key = cacheKey(query, opts.origin);
  const hit = transitCache.get(key);
  if (hit && Date.now() - hit.ts < TRANSIT_CACHE_TTL_MS) {
    notes.push("cached from a recent identical ask");
    return hit.answer;
  }
  // 429 cooldown: Google answers meanwhile; TransitApp is not hammered again.
  if (transitAppCoolingDown()) {
    notes.push(`TransitApp rate-limited — cooling down, retry in ~${Math.max(1, Math.ceil((transitAppCooldownUntil - Date.now()) / 1000))}s`);
    return null;
  }
  const { from, to } = parseTransitQuery(query);
  let answer: string | null;
  try {
    answer =
      from && to && from.toLowerCase() !== to.toLowerCase()
        ? await transitAppPlan(opts, from, to, notes)
        : await transitAppDepartures(opts, from ?? to ?? query, notes);
  } catch (err) {
    if (err instanceof TaRateLimitError) {
      const waitS = Math.max(err.retryAfterSeconds, TRANSIT_COOLDOWN_MS / 1000);
      transitAppCooldownUntil = Date.now() + waitS * 1000;
      notes.push(`TransitApp 429 — standing down for ${Math.round(waitS)}s`);
      return null;
    }
    throw err;
  }
  if (answer) transitCache.set(key, { ts: Date.now(), answer });
  return answer;
}
