/** /api/transit — live bus/train timing: dedicated feed primary, Google Maps transit fallback. */

import { NextResponse, type NextRequest } from "next/server";
import { getTransit } from "@/lib/maps";
import { addEvent, getStore } from "@/lib/store";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: { query?: unknown; origin?: { lat?: unknown; lng?: unknown } };
  try {
    body = (await req.json()) as { query?: unknown; origin?: { lat?: unknown; lng?: unknown } };
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const query = typeof body.query === "string" && body.query.trim() ? body.query.trim() : null;
  if (!query) return NextResponse.json({ error: "query is required" }, { status: 400 });

  const lat = typeof body.origin?.lat === "number" ? body.origin.lat : null;
  const lng = typeof body.origin?.lng === "number" ? body.origin.lng : null;
  const result = await getTransit(query, lat !== null && lng !== null ? { lat, lng } : null);
  addEvent(
    store,
    "transit",
    "transit_query",
    result.live
      ? `Live transit data for "${query}" from ${result.source}`
      : `No live transit for "${query}" — ${result.note ?? "no source available"}`,
    result.live ? "info" : "warning",
    result.note ? { note: result.note } : undefined,
  );
  return NextResponse.json(result);
}
