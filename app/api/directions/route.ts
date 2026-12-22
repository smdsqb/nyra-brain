/** /api/directions — step-by-step routing; Google (traffic) when keyed, OSM otherwise. */

import { NextResponse, type NextRequest } from "next/server";
import { getDirections } from "@/lib/maps";
import { addEvent, getStore } from "@/lib/store";

interface DirectionsBody {
  destination?: unknown;
  origin?: unknown;
  originText?: unknown;
}

interface OriginInput {
  lat?: unknown;
  lng?: unknown;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: DirectionsBody;
  try {
    body = (await req.json()) as DirectionsBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const destination = typeof body.destination === "string" && body.destination.trim() ? body.destination.trim() : null;
  if (!destination) {
    return NextResponse.json({ error: "destination is required" }, { status: 400 });
  }

  const originRaw = (body.origin ?? null) as OriginInput | null;
  const lat = originRaw && Number.isFinite(Number(originRaw.lat)) ? Number(originRaw.lat) : null;
  const lng = originRaw && Number.isFinite(Number(originRaw.lng)) ? Number(originRaw.lng) : null;
  const origin = lat !== null && lng !== null ? { lat, lng } : null;
  // The user may name their start in words ("from Avila Gardens").
  const originText = typeof body.originText === "string" && body.originText.trim() ? body.originText.trim() : null;

  const result = await getDirections(destination, origin, originText);
  addEvent(store, "maps", "directions", `Directions to "${destination}" via ${result.source}: ${result.ok ? result.summary : result.error}`, result.ok ? "info" : "warning");
  return NextResponse.json(result);
}
