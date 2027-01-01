/**
 * /api/memory — DEVICE CONTRACT endpoint. Session memory (names, preferences).
 * Kept in the in-memory store; the session-recall test drives this.
 *
 * DELETE ?key=<memory key> — the FORGET endpoint (trust product): the family
 * app removes one fact for good. AUTH-PROTECTED: requires the household
 * bearer session (the glasses never delete memory; Nyra's own tools act on
 * the store directly).
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore , markDirty } from "@/lib/store";
import { forgetMemory, verifySessionToken } from "@/lib/household";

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

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  const check = verifySessionToken(store, req.headers.get("authorization"));
  if (!check.ok) {
    return NextResponse.json({ error: check.error }, { status: check.status });
  }
  const key = req.nextUrl.searchParams.get("key") ?? "";
  if (!key) {
    return NextResponse.json({ error: "pass ?key=<memory key>" }, { status: 400 });
  }
  if (!forgetMemory(store, key)) {
    return NextResponse.json({ error: "no such memory" }, { status: 404 });
  }
  markDirty();
  addEvent(store, "api", "memory_forgot", `Forgotten: ${key}`);
  return NextResponse.json({ ok: true, memory: store.memory });
}
