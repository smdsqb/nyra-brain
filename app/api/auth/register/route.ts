/**
 * /api/auth/register — companion app: create THE household for this
 * deployment (first run only). Returns the six-digit household code ONCE
 * (plain code is never stored — only its sha-256) and a bearer session
 * token for the registering device. See lib/household.ts.
 *
 * POST {name?} -> 200 {ok, household:{id,name,createdAt}, code, token}
 *           or 409 {error} when a household already exists
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { registerHousehold } from "@/lib/household";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: { name?: unknown } = {};
  try {
    body = (await req.json()) as { name?: unknown };
  } catch {
    body = {}; // registration without a name is allowed
  }
  const name = typeof body.name === "string" ? body.name : undefined;

  const result = registerHousehold(store, { name });
  if (!result.ok) {
    addEvent(store, "api", "household_register_refused", result.error, "warning");
    return NextResponse.json({ error: result.error }, { status: 409 });
  }

  addEvent(store, "api", "household_registered", `${result.household.name} is set up. The six-digit household code was shown once to the registering device.`);
  return NextResponse.json({
    ok: true,
    household: result.household,
    code: result.code,
    token: result.token,
  });
}
