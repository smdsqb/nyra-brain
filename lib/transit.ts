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
}

interface TaItinerary {
  headsign?: string;
  schedule_items?: TaScheduleItem[];
}

interface TaRoute {
  route_short_name?: string;
  route_long_name?: string;
  route_mode_name?: string;
  route_timezone?: string;
  itineraries?: TaItinerary[];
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

async function taGet(opts: TransitOpts, path: string, params: Record<string, string | number | boolean | undefined>): Promise<unknown> {
  const url = `${opts.base.replace(/\/+$/, "")}${path}?${qs(params)}`;
  const res = await fetch(url, { headers: { apiKey: opts.key, Accept: "application/json" } });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`HTTP ${res.status} ${text}`);
  }
  return (await res.json()) as unknown;
}

/** Google Geocoding API: text -> coords. Separate API; may be disabled -> null. */
export async function geocodeText(text: string, mapsKey?: string): Promise<GeoPoint | null> {
  if (!mapsKey || !text) return null;
  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(text)}&key=${mapsKey}`;
    const res = await fetch(url);
    const json = (await res.json()) as { status?: string; results?: { geometry?: { location?: { lat?: number; lng?: number } } }[] };
    const loc = json.status === "OK" ? json.results?.[0]?.geometry?.location : null;
    if (loc && typeof loc.lat === "number" && typeof loc.lng === "number") return { lat: loc.lat, lng: loc.lng };
  } catch {
    /* fall through */
  }
  return null;
}

/** Search TransitApp stops by name near an anchor point. */
async function searchStops(opts: TransitOpts, query: string, anchor: GeoPoint | null): Promise<TaStop[]> {
  if (!anchor) return [];
  const json = (await taGet(opts, "/v4/public/search_stops", {
    lat: anchor.lat.toFixed(6),
    lon: anchor.lng.toFixed(6),
    query,
    max_num_results: 5,
  })) as { stops?: TaStop[] } | TaStop[];
  const stops = Array.isArray(json) ? json : (json.stops ?? []);
  return stops.filter((s) => s.global_stop_id);
}

/** Live departures for one stop, formatted senior-calm. TZ-relative (in X min) so no timezone math needed. */
export function formatDepartures(stopName: string, routes: TaRoute[], now = Date.now()): string {
  const rows: string[] = [];
  for (const r of routes.slice(0, 6)) {
    const line = r.route_short_name ?? r.route_long_name ?? "route";
    const mode = r.route_mode_name ?? "";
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
      rows.push(`${mode ? `${mode} ` : ""}${line} to ${it.headsign ?? "?"}: in ${m} min${live ? " (live)" : " (scheduled)"}`);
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
    const mode = route?.route_mode_name ?? "transit";
    const dep = (leg.departures ?? []).map((d) => d.departure_time ?? d.scheduled_departure_time).find((t) => typeof t === "number");
    const head = route?.itineraries?.[0]?.headsign;
    const depPart = typeof dep === "number" ? `departs in ${Math.max(0, Math.round((dep * 1000 - now) / 60000))} min` : "departs soon";
    parts.push(`${mode} ${line}${head ? ` towards ${head}` : ""} (${depPart}, ${Math.round((leg.duration ?? 0) / 60)} min ride)`);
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
  const anchor = opts.origin ?? (await geocodeText(from, opts.mapsKey));
  let fromStop: TaStop | null = null;
  let toStop: TaStop | null = null;
  try {
    const stops = await searchStops(opts, from, anchor);
    fromStop = stops[0] ?? null;
    const toStops = await searchStops(opts, to, anchor);
    toStop = toStops[0] ?? null;
    if (fromStop) notes.push(`from-stop "${fromStop.stop_name}"`);
    if (toStop) notes.push(`to-stop "${toStop.stop_name}"`);
  } catch (err) {
    notes.push(`stop search failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const params: Record<string, string | number | undefined> = {};
  if (fromStop?.global_stop_id) params.from_global_stop_id = fromStop.global_stop_id;
  else {
    const coords = opts.origin ?? (await geocodeText(from, opts.mapsKey));
    if (!coords) {
      notes.push(`cannot locate origin "${from}"`);
      return null;
    }
    params.from_lat = coords.lat.toFixed(6);
    params.from_lon = coords.lng.toFixed(6);
  }
  if (toStop?.global_stop_id) params.to_global_stop_id = toStop.global_stop_id;
  else {
    const coords = await geocodeText(to, opts.mapsKey);
    if (!coords) {
      notes.push(`cannot locate destination "${to}"`);
      return null;
    }
    params.to_lat = coords.lat.toFixed(6);
    params.to_lon = coords.lng.toFixed(6);
  }

  const json = (await taGet(opts, "/v4/public/plan", { ...params, should_update_realtime: true, num_result: 1 })) as { itineraries?: TaPlanItinerary[] };
  const it = json.itineraries?.[0];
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
  const json = (await taGet(opts, "/v4/public/stop_departures", {
    global_stop_ids: stop.global_stop_id,
    should_update_realtime: true,
    max_num_departures: 6,
  })) as { routes?: TaRoute[] };
  return formatDepartures(stop.stop_name ?? query, json.routes ?? []);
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
      transitDetails?: {
        stopDetails?: { departureStop?: { name?: string }; arrivalStop?: { name?: string } };
        headsign?: string;
        stopCount?: number;
        transitLine?: { name?: string; nameShort?: string; vehicle?: { type?: string } };
      };
    }[];
  }[];
}

export async function routesApiTransit(
  mapsKey: string,
  origin: { coords?: GeoPoint | null; text: string },
  destination: { coords?: GeoPoint | null; text: string },
): Promise<{ answer: string | null; note: string }> {
  const waypoint = (w: { coords?: GeoPoint | null; text: string }) =>
    w.coords
      ? { location: { latLng: { latitude: w.coords.lat, longitude: w.coords.lng } } }
      : { address: { addressLines: [w.text] } };
  try {
    const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": mapsKey,
        "X-Goog-FieldMask": "routes.legs.departureTime,routes.legs.arrivalTime,routes.legs.transitDetails",
      },
      body: JSON.stringify({
        origin: waypoint(origin),
        destination: waypoint(destination),
        travelMode: "TRANSIT",
        departureTime: new Date().toISOString(),
        computeAlternativeRoutes: false,
      }),
    });
    const json = (await res.json().catch(() => ({}))) as RoutesApiResponse & { error?: { message?: string } };
    const leg = json.routes?.[0]?.legs?.[0];
    if (!res.ok || !leg?.transitDetails) {
      const msg = json.error?.message ?? `HTTP ${res.status}`;
      return { answer: null, note: `Routes API (new): ${msg.slice(0, 240)}` };
    }
    const td = leg.transitDetails;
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
  const { from, to } = parseTransitQuery(query);
  if (from && to && from.toLowerCase() !== to.toLowerCase()) {
    return transitAppPlan(opts, from, to, notes);
  }
  return transitAppDepartures(opts, to, notes);
}
