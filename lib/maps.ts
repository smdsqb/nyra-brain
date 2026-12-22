/**
 * lib/maps.ts — directions / geocoding / transit.
 *
 * MAPS_API_KEY present  -> Google Maps Platform (Geocoding + Directions with traffic).
 * Absent                -> OpenStreetMap fallback: Nominatim geocoding + OSRM routing
 *                          (public demo servers; no traffic data — stated honestly).
 *
 * TRANSIT_API_KEY (+ optional TRANSIT_API_URL) present -> live transit pass-through.
 * Absent -> { live: false } and the model is instructed to say live timing is
 * unavailable and answer only from general schedule knowledge. Never invented.
 */

export interface DirectionsResult {
  ok: boolean;
  source: string;
  summary: string;
  steps: string[];
  traffic: "available" | "unavailable";
  error?: string;
}

export interface TransitResult {
  live: boolean;
  source: string;
  answer: string | null;
  /** Diagnostics: what was tried / why live:false, surfaced in the tool log. */
  note?: string;
  raw?: unknown;
}

import { geocodeText, hereDepartures, parseTransitQuery, preferredLineFromQuery, resolveStopAnchor, routesApiTransit, transitlandDepartures, transitlandRouting } from "./transit";

export { parseTransitQuery };

const UA = "NyraBrain-TestHarness/1.0 (github.com/smdsqb/nyra-brain)";

interface OSMGeocodeHit {
  display_name?: string;
  lat?: string;
  lon?: string;
}

async function geocodeOSM(query: string): Promise<{ lat: number; lng: number; label: string } | null> {
  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&limit=1`;
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    if (!res.ok) return null;
    const hits = (await res.json()) as OSMGeocodeHit[];
    const hit = hits[0];
    if (!hit?.lat || !hit?.lon) return null;
    return { lat: Number(hit.lat), lng: Number(hit.lon), label: hit.display_name ?? query };
  } catch {
    return null;
  }
}

interface OSRMStep {
  distance?: number;
  duration?: number;
  maneuver?: { type?: string; modifier?: string };
  name?: string;
}

interface OSRMRouteResponse {
  code?: string;
  routes?: {
    distance?: number;
    duration?: number;
    legs?: { steps?: OSRMStep[] }[];
  }[];
}

function km(m: number): string {
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

function minutes(s: number): number {
  return Math.max(1, Math.round(s / 60));
}

/** Turn an OSRM step into a senior-calm instruction. */
function osrmStepText(step: OSRMStep): string {
  const type = step.maneuver?.type ?? "continue";
  const mod = step.maneuver?.modifier ?? "";
  const road = step.name ? ` onto ${step.name}` : "";
  const dist = step.distance !== undefined ? ` for ${km(step.distance)}` : "";
  const verb =
    type === "depart" ? "Start" :
    type === "arrive" ? "You have arrived" :
    type === "turn" ? (mod ? `Turn ${mod}` : "Turn") :
    type === "roundabout" ? "At the roundabout, take the exit" :
    type === "merge" ? "Merge" :
    type === "on ramp" ? "Take the ramp" :
    type === "off ramp" ? "Take the exit" :
    type === "continue" ? "Continue" :
    type === "new name" ? "Continue" :
    "Continue";
  if (type === "arrive") return `${verb}.`;
  return `${verb}${road}${dist}.`;
}

async function directionsOSM(
  origin: { lat: number; lng: number },
  destQuery: string,
): Promise<DirectionsResult> {
  const dest = await geocodeOSM(destQuery);
  if (!dest) {
    return { ok: false, source: "osm", summary: "", steps: [], traffic: "unavailable", error: `Could not find "${destQuery}" on OpenStreetMap.` };
  }
  const url = `https://router.project-osrm.org/route/v1/driving/${origin.lng},${origin.lat};${dest.lng},${dest.lat}?overview=false&steps=true`;
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA } });
    const json = (await res.json()) as OSRMRouteResponse;
    const route = json.routes?.[0];
    const rawSteps = route?.legs?.[0]?.steps ?? [];
    const steps = rawSteps.slice(0, 12).map(osrmStepText);
    if (json.code !== "Ok" || !route || steps.length === 0) {
      return { ok: false, source: "osm", summary: "", steps: [], traffic: "unavailable", error: `No route found to "${destQuery}".` };
    }
    return {
      ok: true,
      source: "osm (OpenStreetMap geocode + OSRM routing)",
      summary: `${km(route.distance ?? 0)}, about ${minutes(route.duration ?? 60)} minutes by car. No live traffic in the OSM fallback.`,
      steps,
      traffic: "unavailable",
    };
  } catch (err) {
    return { ok: false, source: "osm", summary: "", steps: [], traffic: "unavailable", error: `Routing failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

interface GoogleDirectionsResponse {
  status?: string;
  routes?: {
    summary?: string;
    legs?: {
      distance?: { text?: string };
      duration?: { text?: string };
      duration_in_traffic?: { text?: string };
      steps?: { html_instructions?: string }[];
    }[];
  }[];
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim();
}

async function directionsGoogle(
  origin: { lat: number; lng: number },
  destQuery: string,
  key: string,
): Promise<DirectionsResult> {
  const url =
    `https://maps.googleapis.com/maps/api/directions/json?origin=${origin.lat},${origin.lng}` +
    `&destination=${encodeURIComponent(destQuery)}&mode=driving&departure_time=now&traffic_model=best_guess&key=${key}`;
  try {
    const res = await fetch(url);
    const json = (await res.json()) as GoogleDirectionsResponse;
    const leg = json.routes?.[0]?.legs?.[0];
    if (json.status !== "OK" || !leg) {
      return { ok: false, source: "google", summary: "", steps: [], traffic: "unavailable", error: `Google Directions: ${json.status ?? "no route"}` };
    }
    return {
      ok: true,
      source: "google (Maps Platform Directions, live traffic)",
      summary: `${leg.distance?.text ?? "?"}, about ${leg.duration_in_traffic?.text ?? leg.duration?.text ?? "?"}.`,
      steps: (leg.steps ?? []).slice(0, 12).map((s) => stripTags(s.html_instructions ?? "")),
      traffic: "available",
    };
  } catch (err) {
    return { ok: false, source: "google", summary: "", steps: [], traffic: "unavailable", error: `Google Directions failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// --- Google Routes API (new) directions — the get_directions primary. ------
// The legacy Directions JSON API is REQUEST_DENIED on this project, while the
// Routes API is demonstrably enabled (transit routing already works through
// it), so driving/walking/cycling directions move here.

interface RoutesDirectionsResponse {
  routes?: {
    duration?: string;
    distanceMeters?: number;
    localizedValues?: {
      distance?: { text?: string };
      duration?: { text?: string };
    };
    legs?: { steps?: { navigationInstruction?: { instructions?: string; maneuver?: string }; distanceMeters?: number }[] }[];
  }[];
  error?: { message?: string; details?: unknown[] };
}

const INSTRUCTION_WORDS: Record<string, string> = {
  DEPART: "Start",
  ARRIVE: "You have arrived",
  TURN_LEFT: "Turn left",
  TURN_RIGHT: "Turn right",
  SLIGHT_LEFT: "Bear left",
  SLIGHT_RIGHT: "Bear right",
  SHARP_LEFT: "Sharp left",
  SHARP_RIGHT: "Sharp right",
  UTURN_LEFT: "U-turn to the left",
  UTURN_RIGHT: "U-turn to the right",
  RAMP_LEFT: "Take the ramp on the left",
  RAMP_RIGHT: "Take the ramp on the right",
  FERRY: "Take the ferry",
  ROUNDABOUT_LEFT: "At the roundabout take the left exit",
  ROUNDABOUT_RIGHT: "At the roundabout take the right exit",
  MERGE: "Merge",
  MERGE_LEFT: "Merge left",
  MERGE_RIGHT: "Merge right",
  KEEP_LEFT: "Keep left",
  KEEP_RIGHT: "Keep right",
  CONTINUE: "Continue",
  NAME_CHANGE: "Continue",
};

/** Detect the travel mode from the phrasing of the destination request. */
export function detectTravelMode(text: string): "WALK" | "BICYCLE" | "TRANSIT" | "DRIVE" {
  const d = text.toLowerCase();
  if (/\b(walk|walking|on foot|footpath)\b/.test(d)) return "WALK";
  if (/\b(cycle|cycling|bike|biking|bicycle)\b/.test(d)) return "BICYCLE";
  if (/\b(transit|bus|train|metro|tube|subway|underground)\b/.test(d)) return "TRANSIT";
  return "DRIVE";
}

export async function routesApiDirections(
  mapsKey: string,
  origin: { lat: number; lng: number },
  destQuery: string,
): Promise<DirectionsResult> {
  const travelMode = detectTravelMode(destQuery);
  const body: Record<string, unknown> = {
    origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lng } } },
    destination: { address: destQuery },
    travelMode,
  };
  if (travelMode === "DRIVE") {
    // Routes rejects departureTime under TRAFFIC_UNAWARE (its default when
    // routingPreference is omitted) — declare TRAFFIC_AWARE explicitly.
    body.routingPreference = "TRAFFIC_AWARE";
    // +60 s margin: Google rejects departureTime judged not-future, and the
    // server clock can trail Google's by a second or two ("Timestamp must be
    // set to a future time." — caught on prod right after the TRAFFIC_UNAWARE fix).
    body.departureTime = new Date(Date.now() + 60_000).toISOString();
  }
  // Only paths that exist in the response schema (the transit lesson learned).
  const FIELD_MASK =
    "routes.duration,routes.distanceMeters,routes.localizedValues.distance,routes.localizedValues.duration,routes.legs.steps.navigationInstruction,routes.legs.steps.distanceMeters";
  try {
    const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": mapsKey, "X-Goog-FieldMask": FIELD_MASK },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000), // the Live model waits on us — stay fast
    });
    const json = (await res.json().catch(() => ({}))) as RoutesDirectionsResponse;
    const route = json.routes?.[0];
    if (!res.ok || !route) {
      const err = json.error;
      const detail = err?.details ? ` ${JSON.stringify(err.details).slice(0, 160)}` : "";
      return { ok: false, source: "google-routes", summary: "", steps: [], traffic: "unavailable", error: `Routes API (new) directions: ${(err?.message ?? `HTTP ${res.status}`) + detail}`.slice(0, 300) };
    }
    const durS = /^([\d.]+)s$/.exec(route.duration ?? "")?.[1];
    const dist = route.localizedValues?.distance?.text ?? (route.distanceMeters !== undefined ? km(route.distanceMeters) : "?");
    const dur = route.localizedValues?.duration?.text ?? (durS ? `about ${minutes(parseFloat(durS))} min` : "?");
    const modeLabel = travelMode === "DRIVE" ? "by car" : travelMode === "WALK" ? "on foot" : travelMode === "BICYCLE" ? "by bike" : "by transit";
    const rawSteps = route.legs?.[0]?.steps ?? [];
    const steps = rawSteps
      .slice(0, 12)
      .map((st) => {
        // navigationInstruction is an OBJECT: { instructions, maneuver } —
        // keying INSTRUCTION_WORDS by the whole object produced "Continue"
        // for every step (the 25-min route with twelve "Continue"s).
        const ni = st.navigationInstruction ?? {};
        const verb = ni.instructions?.trim()
          || (INSTRUCTION_WORDS[ni.maneuver ?? ""] ?? "Continue");
        const d = st.distanceMeters !== undefined ? ` (${km(st.distanceMeters)})` : "";
        return `${verb}${d}.`;
      });
    return {
      ok: true,
      source: `Google Routes API (new) — ${travelMode.toLowerCase()}`,
      summary: `${dist}, about ${dur} ${modeLabel}.`,
      steps,
      traffic: travelMode === "DRIVE" ? "available" : "unavailable",
    };
  } catch (err) {
    return { ok: false, source: "google-routes", summary: "", steps: [], traffic: "unavailable", error: `Routes API directions failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function getDirections(
  destination: string,
  origin: { lat: number; lng: number } | null,
  originText?: string | null,
): Promise<DirectionsResult> {
  const key = process.env.MAPS_API_KEY?.trim();
  // The user may NAME their start ("from Avila Gardens") — that beats needing
  // device geolocation, which can be denied or slow in the browser.
  if (!origin && originText?.trim()) {
    origin = await geocodeText(originText.trim(), key ?? undefined);
  }
  if (!origin) {
    return {
      ok: false,
      source: key ? "google" : "osm",
      summary: "",
      steps: [],
      traffic: "unavailable",
      error: "I do not have your location yet. Allow location in the browser, or tell me where you are starting from.",
    };
  }
  const notes: string[] = [];
  if (key) {
    // 1) Routes API (new) — the enabled Google path.
    const viaNew = await routesApiDirections(key, origin, destination);
    if (viaNew.ok) return viaNew;
    notes.push(viaNew.error ?? "Routes API (new) failed");
  }
  // 2) OSM keyless safety net — BEFORE the legacy Google path, which has been
  //    REQUEST_DENIED on this project every single time; trying it first just
  //    adds latency (the 14:34 log: three dead layers before any answer).
  {
    const osm = await directionsOSM(origin, destination);
    if (osm.ok) return osm;
    notes.push(osm.error ?? "OSM failed");
  }
  if (key) {
    const legacy = await directionsGoogle(origin, destination, key);
    if (legacy.ok) return legacy;
    notes.push(legacy.error ?? "legacy Directions failed");
  }
  return { ok: false, source: "none", summary: "", steps: [], traffic: "unavailable", error: notes.join("; ") };
}

/**
 * Transit, in real time, with an honest downgrade chain:
 *   1. TransitApp v4 (TRANSIT_API_KEY; TRANSIT_API_URL is the base URL,
 *      default https://external.transitapp.com): stop search -> LIVE
 *      departures, or full journey planning, both real-time.
 *   2. Google Routes API (new) transit via MAPS_API_KEY (the legacy Directions
 *      JSON API is deprecated and disabled on the project: REQUEST_DENIED).
 *   3. Nothing works -> { live: false } + a note spelling out exactly what was
 *      tried, so the tool log shows the fix instead of a silent dead end.
 */
export async function getTransit(query: string, origin?: { lat: number; lng: number } | null): Promise<TransitResult> {
  const notes: string[] = [];
  const key = process.env.TRANSIT_API_KEY?.trim();
  const mapsKey = process.env.MAPS_API_KEY?.trim();
  const { from, to } = parseTransitQuery(query);

  // ------------------------------------------------------------------
  // DEPARTURES-STYLE ask ("trains from Bath", "bus 4 from Avila Gardens",
  // "when is my bus coming"). ORDER (owner's spec): Transitland FIRST,
  // then the og TransitApp, then HERE. Google Routes has NO stop-departures
  // endpoint, so it never sees these; Transitland has no journey planner,
  // so it only appears on this branch.
  // ------------------------------------------------------------------
  if (!to) {
    const linePref = preferredLineFromQuery(query);
    const loc = await resolveStopAnchor(from ?? query, origin ?? null, notes, mapsKey);
    if (loc) {
      const tl = await transitlandDepartures(loc.anchor, loc.stopText, notes, linePref);
      if (tl) {
        return { live: true, source: "Transitland v2 (real-time)", answer: tl, raw: notes.slice() };
      }
    }
    const anchor = origin ?? loc?.anchor ?? null;
    if (anchor) {
      const here = await hereDepartures(anchor, from ?? query, notes, linePref);
      if (here) {
        return { live: true, source: "HERE Public Transit (real-time)", answer: here, raw: notes.slice() };
      }
    }
    return lastResortTransitAnswer(notes, from);
  }

  // ------------------------------------------------------------------
  // JOURNEY ask ("from X to Y"): the og Transit plans it, Google Routes
  // backs it up, and when both fail the user still gets a calm answer.
  // ------------------------------------------------------------------
  // The explicitly stated "from" wins over the device origin: "from
  // Caldecott" must not start from wherever the phone happens to be.
  let originPoint = origin ?? null;
  if (mapsKey && from) {
    const geoFrom = await geocodeText(from, mapsKey);
    if (geoFrom) originPoint = geoFrom;
  }
  if (!originPoint && !from) {
    notes.push("no origin: no device location and no 'from X' in the query — ask the user where they start from");
    return lastResortTransitAnswer(notes, from);
  }
  // 1) Transitland routing (owner's instruction: og Transit removed for now).
  //    Outside its transit coverage it returns no itineraries and we fall
  //    through to Google Routes.
  if (!mapsKey) {
    notes.push("MAPS_API_KEY not set — cannot locate the destination; Transitland routing needs lat,lon for both ends");
    return lastResortTransitAnswer(notes, from);
  }
  const geoDest = await geocodeText(to, mapsKey);
  if (!geoDest) {
    notes.push(`could not locate destination "${to}"`);
    return lastResortTransitAnswer(notes, from);
  }
  const tl = originPoint ? await transitlandRouting(originPoint, geoDest, notes) : null;
  if (tl) {
    return { live: true, source: "Transitland routing (real-time)", answer: tl, raw: notes.slice() };
  }
  const res = await routesApiTransit(mapsKey, { coords: originPoint, text: from ?? "" }, { coords: geoDest, text: to });
  if (res.answer) {
    return { live: true, source: `Google Routes API (new) — ${res.note}`, answer: res.answer };
  }
  notes.push(res.note);
  return lastResortTransitAnswer(notes, from);
}

/**
 * LAST RESORT — never dead-end on the user. Every layer failed; return a calm
 * honest answer she can speak, instead of an empty failure. No invented data,
 * no invented phone numbers: just what happened and what to do next.
 */
function lastResortTransitAnswer(notes: string[], from: string | null): TransitResult {
  return {
    live: false,
    source: "none",
    answer:
      "I could not get live travel times for that journey just now — my transport feeds did not answer. " +
      "The quickest check is the operator's app or Google Maps, or ask me again in a little while and I will try once more.",
    note: notes.join("; "),
  };
}
