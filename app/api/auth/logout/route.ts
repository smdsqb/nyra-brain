/**
 * /api/auth/logout — companion app: revoke the session presented in the
 * Authorization header (sign out on one device leaves other devices alone).
 * AUTH-PROTECTED: requires Authorization: Bearer <token>.
 *
 * POST -> 200 {ok, revoked:true}
 *      -> 401 {error} unknown session
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { revokeSession, verifySessionToken } from "@/lib/household";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  const check = verifySessionToken(store, req.headers.get("authorization"));
  if (!check.ok) {
    return NextResponse.json({ error: check.error }, { status: check.status });
  }
  revokeSession(store, req.headers.get("authorization"));
  addEvent(store, "api", "household_logout", "A device signed out.");
  return NextResponse.json({ ok: true, revoked: true });
}
