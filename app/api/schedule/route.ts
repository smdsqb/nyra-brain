/** /api/schedule — DEVICE CONTRACT endpoint. Medication schedule store. */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore, nextId, type NyraStore , markDirty } from "@/lib/store";
import type { DoseTime, ScheduleItem } from "@/lib/types";

interface ScheduleInput {
  drugGeneric?: unknown;
  brandAliases?: unknown;
  strengthMg?: unknown;
  form?: unknown;
  times?: unknown;
  courseEndDate?: unknown;
}

function validateItem(input: ScheduleInput): { item: ScheduleItem } | { error: string } {
  const drugGeneric = typeof input.drugGeneric === "string" ? input.drugGeneric.trim().toLowerCase() : "";
  const strengthMg = typeof input.strengthMg === "number" ? input.strengthMg : Number(input.strengthMg);
  const form = typeof input.form === "string" && input.form.trim() ? input.form.trim() : "tablet";
  const times = Array.isArray(input.times) ? (input.times as unknown[]).filter((t): t is DoseTime => t === "morning" || t === "evening") : [];
  const courseEndDate = typeof input.courseEndDate === "string" ? input.courseEndDate : "";
  const brandAliases = Array.isArray(input.brandAliases)
    ? (input.brandAliases as unknown[]).filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];

  if (!drugGeneric) return { error: "drugGeneric is required" };
  if (!Number.isFinite(strengthMg) || strengthMg <= 0) return { error: "strengthMg must be a positive number" };
  if (times.length === 0) return { error: "times must include at least one of: morning, evening" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(courseEndDate)) return { error: "courseEndDate must be YYYY-MM-DD" };

  return {
    item: {
      id: nextId("med"),
      drugGeneric,
      brandAliases,
      strengthMg,
      form,
      times,
      courseEndDate,
    },
  };
}

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  return NextResponse.json({ schedule: store.schedule });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store: NyraStore = getStore();
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const items: ScheduleInput[] = Array.isArray(body) ? (body as ScheduleInput[]) : [body as ScheduleInput];
  const added: ScheduleItem[] = [];
  const errors: string[] = [];
  for (const raw of items) {
    const parsed = validateItem(raw);
    if ("error" in parsed) {
      errors.push(parsed.error);
      continue;
    }
    store.schedule.push(parsed.item);
    markDirty();
    added.push(parsed.item);
  }

  if (added.length > 0) {
    addEvent(
      store,
      "api",
      "schedule_updated",
      `Schedule updated: added ${added.map((a) => `${a.drugGeneric} ${a.strengthMg}mg`).join(", ")}`,
    );
  }
  return NextResponse.json(
    { ok: errors.length === 0, schedule: store.schedule, added, ...(errors.length ? { errors } : {}) },
    { status: errors.length > 0 && added.length === 0 ? 400 : 200 },
  );
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  const id = req.nextUrl.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "pass ?id=<schedule item id>" }, { status: 400 });
  }
  const before = store.schedule.length;
  store.schedule = store.schedule.filter((s) => s.id !== id);
  addEvent(store, "api", "schedule_updated", `Removed schedule item ${id} (${before - store.schedule.length} removed)`);
  return NextResponse.json({ ok: true, schedule: store.schedule });
}
