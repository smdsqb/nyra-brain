/** /api/notify — DEVICE CONTRACT endpoint. Family notification pipeline. */

import { NextResponse, type NextRequest } from "next/server";
import { getStore } from "@/lib/store";
import { pushNotification } from "@/lib/notify";
import type { NotificationType, Severity } from "@/lib/types";

const TYPES: NotificationType[] = [
  "dose_taken",
  "dose_skipped",
  "medication_warning",
  "fall_alert",
  "fall_cancelled",
  "low_battery",
  "leave_area",
  "call_placed",
  "dose_check_started",
  "verification_aborted",
  "info",
];

const SEVERITIES: Severity[] = ["info", "warning", "critical"];

interface NotifyInput {
  type?: unknown;
  title?: unknown;
  message?: unknown;
  severity?: unknown;
  fanout?: unknown;
  voice?: unknown;
  fanoutContactId?: unknown;
  data?: unknown;
}

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  return NextResponse.json({ alerts: store.alerts });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let input: NotifyInput;
  try {
    input = (await req.json()) as NotifyInput;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const type = typeof input.type === "string" && TYPES.includes(input.type as NotificationType) ? (input.type as NotificationType) : null;
  const message = typeof input.message === "string" && input.message.trim() ? input.message.trim() : null;
  if (!type || !message) {
    return NextResponse.json(
      { error: "type must be one of " + TYPES.join("|") + " and message is required" },
      { status: 400 },
    );
  }
  const severity = typeof input.severity === "string" && SEVERITIES.includes(input.severity as Severity) ? (input.severity as Severity) : undefined;

  const alert = await pushNotification(store, {
    type,
    message,
    ...(severity ? { severity } : {}),
    ...(typeof input.title === "string" && input.title.trim() ? { title: input.title.trim() } : {}),
    ...(input.fanout === true ? { fanout: true } : {}),
    ...(input.voice === true ? { voice: true } : {}),
    ...(typeof input.fanoutContactId === "string" ? { fanoutContactId: input.fanoutContactId } : {}),
    ...(input.data && typeof input.data === "object" ? { data: input.data as Record<string, unknown> } : {}),
  });

  return NextResponse.json({ ok: true, alert, events: store.events.slice(-5) });
}
