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

/** Parse "… from A to B" out of a natural transit question. */
export function parseTransitQuery(query: string): { from: string | null; to: string } {
  const m = /\bfrom\s+(.+?)\s+(?:to|till|until)\s+(.+)$/i.exec(query.trim());
  if (m && m[1] && m[2]) return { from: m[1].trim(), to: m[2].trim() };
  return { from: null, to: query.trim() };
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
  for (const r of routes.slice(0, 6)) {
    const line = r.route_short_name ?? r.route_long_name ?? "route";
    const mode = r.route_mode_name ?? routeTypeName(r.route_type);
    for (const it of r.itineraries ?? []) {
      const dep = (it.schedule_items ?? [])
        .filter((s) => !s.is_cancelled)
        .map((s) => s.departure_time ?? s.scheduled_departure_time)
        .filter((t): t is number => typeof t === "number")
        .sort((a, b) => a - b)[0];
      if (dep === undefined) continue;
      const mins = Math.max(0, Math.round(dep * 1000 - now) / 60000);
      const m = Math.round(mins);
      const live = (it.schedule_items ?? []).some((s) => s.is_real_time && (s.departure_time ?? s.scheduled_departure_time) === dep);
      const depItem = (it.schedule_items ?? []).find((s) => (s.departure_time ?? s.scheduled_departure_time) === dep);
      const platform = depItem?.rt_platform_code ? `, platform ${depItem.rt_platform_code}` : "";
      rows.push(`${mode} ${line} to ${it.headsign ?? "?"}: in ${m} min${platform}${live ? " (live)" : " (scheduled)"}`);
      break; // first departure per route is enough
    }
    if (rows.length >= 4) break;
  }
  if (rows.length === 0) return `No upcoming departures found for ${stopName}.`;
  return `At ${stopName}: ${rows.slice(0, 4).join("; ")}.`;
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
  // Geocode each end independently — an anchor from the origin is wrong for
  // finding the destination's stops.
  const fromCoords = opts.origin ?? (await geocodeText(from, opts.mapsKey));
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
  const anchor = opts.origin ?? (await geocodeText(query, opts.mapsKey));
  if (!anchor) {
    notes.push("no anchor point: no device location and could not geocode the stop name");
    return null;
  }
  const stops = await searchStops(opts, query, anchor);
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

interface RoutesApiResponse {
  routes?: {
    legs?: {
      departureTime?: string;
      arrivalTime?: string;
      steps?: {
        transitDetails?: {
          stopDetails?: { departureStop?: { name?: string }; arrivalStop?: { name?: string } };
          headsign?: string;
          stopCount?: number;
          transitLine?: { name?: string; nameShort?: string; vehicle?: { type?: string } };
        };
      }[];
    }[];
  }[];
}

export async function routesApiTransit(
  mapsKey: string,
  origin: { coords?: GeoPoint | null; text: string },
  destination: { coords?: GeoPoint | null; text: string },
): Promise<{ answer: string | null; note: string }> {
  try {
    const call = (body: Record<string, unknown>): Promise<Response> =>
      fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": mapsKey,
          "X-Goog-FieldMask": "routes.legs.departureTime,routes.legs.arrivalTime,routes.legs.steps.transitDetails",
        },
        body: JSON.stringify(body),
      });
    const full = {
      origin: buildWaypoint(origin),
      destination: buildWaypoint(destination),
      travelMode: "TRANSIT",
      departureTime: new Date().toISOString(),
      computeAlternativeRoutes: false,
    };
    let res = await call(full);
    // TRANSIT is pickier than DRIVE: optional fields we add can be the
    // "invalid argument". Retry with the minimal valid body before giving up.
    if (!res.ok && res.status === 400) {
      res = await call({ origin: full.origin, destination: full.destination, travelMode: "TRANSIT" });
    }
    const json = (await res.json().catch(() => ({}))) as RoutesApiResponse & { error?: { message?: string } };
    const leg = json.routes?.[0]?.legs?.[0];
    const td = leg?.steps?.find((st) => st.transitDetails)?.transitDetails;
    if (!res.ok || !td) {
      const msg = json.error?.message ?? `HTTP ${res.status}`;
      return { answer: null, note: `Routes API (new): ${msg.slice(0, 240)}` };
    }
    const line = td.transitLine?.nameShort ?? td.transitLine?.name ?? "transit";
    const depIn = leg.departureTime ? Math.max(0, Math.round((new Date(leg.departureTime).getTime() - Date.now()) / 60000)) : null;
    const parts = [
      `${td.transitLine?.vehicle?.type ?? "Transit"} ${line}${td.headsign ? ` towards ${td.headsign}` : ""}`,
      depIn !== null ? `departs in about ${depIn} min` : null,
      td.stopDetails?.departureStop?.name ? `from ${td.stopDetails.departureStop.name}` : null,
      leg.arrivalTime ? `arrive about ${new Date(leg.arrivalTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : null,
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
    answer = (from && to && from.toLowerCase() !== to.toLowerCase())
      ? await transitAppPlan(opts, from, to, notes)
      : await transitAppDepartures(opts, to, notes);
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
