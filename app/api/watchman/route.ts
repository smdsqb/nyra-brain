/**
 * /api/watchman — receives a camera burst (JPEG, every ~2.5 s from the
 * browser) and runs it through the megamind's vision ladder. Returns whether
 * Nyra should speak right now and, if so, exactly what she says.
 */

import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { watchmanLook } from "@/lib/watchman";

interface WatchmanRequest {
  /** Bare base64 JPEG (no data: prefix), full-resolution burst frame. */
  frame?: string;
}

export async function POST(request: Request): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "GEMINI_API_KEY is not set." }, { status: 500 });
  }
  const body = (await request.json().catch(() => ({}))) as WatchmanRequest;
  const frame = body.frame?.trim();
  if (!frame) {
    return NextResponse.json({ error: "frame is required" }, { status: 400 });
  }
  const clean = frame.includes(",") ? frame.split(",")[1] ?? frame : frame;

  const store = getStore();
  try {
    const result = await watchmanLook(store, clean);
    addEvent(
      store,
      "vision",
      result.speak ? "watchman_cue" : "watchman_quiet",
      `${result.model}${result.suppressedByGap ? " (cue held: spoke <45s ago)" : ""}${result.fallbacks.length ? ` after ${result.fallbacks.join(", ")}` : ""}: ${result.line || "-"}`.slice(0, 200),
    );
    return NextResponse.json({
      speak: result.speak && !result.suppressedByGap,
      line: result.line,
      model: result.model,
      suppressedByGap: result.suppressedByGap ?? false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "vision", "watchman_error", message.slice(0, 200), "warning");
    return NextResponse.json({ speak: false, line: "", error: message.slice(0, 200) }, { status: 200 });
  }
}
