/**
 * /api/auth/session — companion app: verify a stored bearer token at app
 * start (and let the app display which household it belongs to).
 * AUTH-PROTECTED: requires Authorization: Bearer <token from login/register>.
 *
 * GET -> 200 {ok, household:{id,name,createdAt}, session:{createdAt,expiresAt,deviceName}}
 *     -> 401 {error} unknown / expired session
 */

import { NextResponse, type NextRequest } from "next/server";
import { getStore } from "@/lib/store";
import { publicHousehold, verifySessionToken } from "@/lib/household";

export async function GET(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  const check = verifySessionToken(store, req.headers.get("authorization"));
  if (!check.ok) {
    return NextResponse.json({ error: check.error }, { status: check.status });
  }
  if (!store.household) {
    // A session cannot exist without a household; defensive but honest.
    return NextResponse.json({ error: "no household on this deployment" }, { status: 401 });
  }
  return NextResponse.json({
    ok: true,
    household: publicHousehold(store.household),
    session: {
      createdAt: check.session.createdAt,
      expiresAt: check.session.expiresAt,
      deviceName: check.session.deviceName,
    },
  });
}
