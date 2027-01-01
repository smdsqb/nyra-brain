/**
 * /api/auth/login — companion app: six-digit household code -> bearer session
 * token (30-day TTL). Wrong attempts count toward a calm lockout (10 wrong
 * tries close the door for 15 minutes). See lib/household.ts.
 *
 * POST {code, deviceName?} -> 200 {ok, household:{id,name,createdAt}, token}
 *                          -> 401 {error} wrong code / no household
 *                          -> 429 {error} locked, try again later
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { loginWithCode } from "@/lib/household";

interface LoginBody {
  code?: unknown;
  deviceName?: unknown;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: LoginBody;
  try {
    body = (await req.json()) as LoginBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const code = typeof body.code === "string" ? body.code : "";
  const deviceName = typeof body.deviceName === "string" ? body.deviceName : undefined;

  const result = loginWithCode(store, code, { deviceName });
  if (!result.ok) {
    addEvent(store, "api", "household_login_failed", result.error, "warning");
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  addEvent(store, "api", "household_login", `A device signed in to ${result.household.name}${deviceName ? ` (${deviceName.trim().slice(0, 60)})` : ""}.`);
  return NextResponse.json({ ok: true, household: result.household, token: result.token });
}
