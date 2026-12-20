/**
 * /api/memory — DEVICE CONTRACT endpoint. Session memory (names, preferences).
 * Kept in the in-memory store; the session-recall test drives this.
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore , markDirty } from "@/lib/store";

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  return NextResponse.json({ memory: store.memory });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: { key?: unknown; value?: unknown };
  try {
    body = (await req.json()) as { key?: unknown; value?: unknown };
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const key = typeof body.key === "string" ? body.key.trim().toLowerCase().replace(/\s+/g, "_") : "";
  const value = typeof body.value === "string" ? body.value.trim() : "";
  if (!key || !value) return NextResponse.json({ error: "key and value are required" }, { status: 400 });
  if (Object.keys(store.memory).length >= 50 && !(key in store.memory)) {
    return NextResponse.json({ error: "memory full (50 keys)" }, { status: 400 });
  }
  store.memory[key] = value;
  markDirty();
  addEvent(store, "api", "memory_set", `${key} = ${value}`);
  return NextResponse.json({ ok: true, memory: store.memory });
}
