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

/**
 * Parse "… from A to B" out of a natural transit question. The Directions API
 * accepts plain text addresses, so the from-part can go straight into origin.
 */
export function parseTransitQuery(query: string): { from: string | null; to: string } {
  const m = /\bfrom\s+(.+?)\s+(?:to|till|until)\s+(.+)$/i.exec(query.trim());
  if (m && m[1] && m[2]) return { from: m[1].trim(), to: m[2].trim() };
  return { from: null, to: query.trim() };
}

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

export async function getDirections(
  destination: string,
  origin: { lat: number; lng: number } | null,
): Promise<DirectionsResult> {
  const key = process.env.MAPS_API_KEY?.trim();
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
  return key ? directionsGoogle(origin, destination, key) : directionsOSM(origin, destination);
}

interface GoogleTransitLeg {
  departure_time?: { text?: string };
  arrival_time?: { text?: string };
  steps?: {
    travel_mode?: string;
    transit_details?: {
      line?: { short_name?: string; name?: string; vehicles?: { name?: string }[] };
      headsign?: string;
      num_stops?: number;
      departure_stop?: { name?: string };
      arrival_stop?: { name?: string };
    };
  }[];
}

interface GoogleTransitResponse {
  status?: string;
  routes?: { legs?: GoogleTransitLeg[]; fare?: { text?: string } }[];
}

function describeTransitLegs(route: NonNullable<GoogleTransitResponse["routes"]>[number], dest: string): string {
  const leg = route.legs?.[0];
  if (!leg) return "No transit leg found.";
  const lines: string[] = [];
  const dep = leg.departure_time?.text ?? "now";
  const arr = leg.arrival_time?.text ?? "?";
  const ride = leg.steps?.filter((s) => s.travel_mode === "TRANSIT" && s.transit_details) ?? [];
  const lineDesc = ride
    .map((s) => {
      const t = s.transit_details!;
      const line = t.line?.short_name ?? t.line?.name ?? "line";
      return `${line} towards ${t.headsign ?? "?"} from ${t.departure_stop?.name ?? "?"} to ${t.arrival_stop?.name ?? "?"} (${t.num_stops ?? "?"} stops)`;
    })
    .join("; then ");
  lines.push(`Depart ${dep}, arrive around ${arr}.`);
  if (lineDesc) lines.push(lineDesc + ".");
  if (route.fare?.text) lines.push(`Fare about ${route.fare.text}.`);
  lines.push(`Destination: ${dest}.`);
  return lines.join(" ");
}

/**
 * Transit, in real time, with an honest downgrade chain:
 *   1. TRANSIT_API_KEY + TRANSIT_API_URL pass-through feed (the dedicated provider).
 *   2. TRANSIT_API_KEY alone or feed failure -> Google Maps transit via the
 *      existing MAPS_API_KEY (`mode=transit&departure_time=now` returns
 *      near-real-time departures: GTFS schedules blended with live service
 *      alerts and vehicle positions).
 *   3. Nothing configured -> { live: false } + a note saying exactly why, so
 *      the tool log shows what to fix instead of a silent dead end.
 * Origin resolution order: device coordinates > "from X to Y" in the query.
 */
export async function getTransit(query: string, origin?: { lat: number; lng: number } | null): Promise<TransitResult> {
  const notes: string[] = [];
  const key = process.env.TRANSIT_API_KEY?.trim();
  const feedUrl = process.env.TRANSIT_API_URL?.trim();

  // 1) Dedicated transit feed — primary.
  if (key && feedUrl) {
    try {
      const url = feedUrl.includes("?") ? `${feedUrl}&apikey=${encodeURIComponent(key)}&q=${encodeURIComponent(query)}` : `${feedUrl}?apikey=${encodeURIComponent(key)}&q=${encodeURIComponent(query)}`;
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (res.ok) {
        const json: unknown = await res.json();
        return { live: true, source: feedUrl, answer: "Live transit data fetched — see raw payload.", raw: json };
      }
      notes.push(`transit feed HTTP ${res.status}`);
    } catch (err) {
      notes.push(`transit feed failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (key && !feedUrl) {
    notes.push("TRANSIT_API_KEY is set but TRANSIT_API_URL is not — key alone is not a feed; add the provider's query endpoint URL to use it");
  }

  // 2) Google Maps transit fallback — needs no extra account beyond MAPS_API_KEY.
  const mapsKey = process.env.MAPS_API_KEY?.trim();
  if (!mapsKey) {
    notes.push("MAPS_API_KEY not set — no Maps transit fallback available");
    return { live: false, source: "none", answer: null, note: notes.join("; ") };
  }

  const { from, to } = parseTransitQuery(query);
  const originParam = origin ? `${origin.lat},${origin.lng}` : from;
  if (!originParam) {
    notes.push("no origin: no device location and no 'from X' in the query — ask the user where they are starting from");
    return { live: false, source: "google-maps-transit", answer: null, note: notes.join("; ") };
  }
  const url =
    `https://maps.googleapis.com/maps/api/directions/json?origin=${encodeURIComponent(originParam)}` +
    `&destination=${encodeURIComponent(to)}&mode=transit&departure_time=now&alternatives=false&key=${mapsKey}`;
  try {
    const res = await fetch(url);
    const json = (await res.json()) as GoogleTransitResponse;
    const route = json.routes?.[0];
    if (json.status === "OK" && route?.legs?.[0]) {
      return { live: true, source: "google-maps-transit (near-real-time)", answer: describeTransitLegs(route, to), raw: json };
    }
    notes.push(`Maps transit ${json.status}${(json as { error_message?: string }).error_message ? `: ${(json as { error_message?: string }).error_message}` : ""}`);
    return { live: false, source: "google-maps-transit", answer: null, note: notes.join("; "), raw: json.status ?? null };
  } catch (err) {
    notes.push(`Maps transit request failed: ${err instanceof Error ? err.message : String(err)}`);
    return { live: false, source: "google-maps-transit", answer: null, note: notes.join("; ") };
  }
}
