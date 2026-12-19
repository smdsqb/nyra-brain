/**
 * /api/events — DEVICE CONTRACT endpoint.
 * GET: the tool event log (everything the harness has done, timestamped).
 * DELETE: clear the session (schedule, events, alerts, memory, verification).
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, clearSession, getStore } from "@/lib/store";
import type { Severity } from "@/lib/types";

export async function GET(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  const limitParam = req.nextUrl.searchParams.get("limit");
  const limit = limitParam ? Math.max(1, Math.min(2000, Number(limitParam))) : 500;
  const events = store.events.slice(-limit);
  return NextResponse.json({
    events,
    alerts: store.alerts.slice(-50),
    memory: store.memory,
    doseTakenKeys: store.doseTakenKeys,
    verification: store.verification,
  });
}

/** Client / device side logging: language detection, tool evidence, sensor notes. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: { source?: unknown; type?: unknown; message?: unknown; severity?: unknown; data?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const type = typeof body.type === "string" && body.type.trim() ? body.type.trim() : null;
  const message = typeof body.message === "string" && body.message.trim() ? body.message.trim() : null;
  if (!type || !message) {
    return NextResponse.json({ error: "type and message are required" }, { status: 400 });
  }
  const source = typeof body.source === "string" ? body.source : "api";
  const allowedSources = ["tool", "api", "system", "transcript", "language", "verification", "sos", "twilio", "maps", "transit"] as const;
  type AllowedSource = (typeof allowedSources)[number];
  const severity: Severity = body.severity === "warning" || body.severity === "critical" ? body.severity : "info";
  const entry = addEvent(
    store,
    (allowedSources as readonly string[]).includes(source) ? (source as AllowedSource) : "api",
    type,
    message,
    severity,
    body.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : undefined,
  );
  return NextResponse.json({ ok: true, event: entry });
}

export async function DELETE(): Promise<NextResponse> {
  const store = getStore();
  clearSession(store);
  return NextResponse.json({ ok: true, cleared: true, events: [] });
}
