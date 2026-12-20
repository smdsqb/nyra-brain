/** /api/pair — glasses <-> companion app pairing (see lib/pairing.ts).
 *
 * POST {action:"start"}                          -> {challenge} (Nyra speaks the code)
 * POST {action:"claim", code, name?, pushToken?, platform?} -> {app}
 * POST {action:"remove", id}                     -> unpair
 * GET                                            -> paired apps + open challenges (log view)
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { claimPairing, registerOwnerApp, removePairedApp, startPairing } from "@/lib/pairing";

interface PairRequest {
  action?: unknown;
  code?: unknown;
  name?: unknown;
  pushToken?: unknown;
  platform?: unknown;
  id?: unknown;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: PairRequest;
  try {
    body = (await req.json()) as PairRequest;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const action = typeof body.action === "string" ? body.action : "";
  if (action === "start") {
    const challenge = startPairing(store);
    addEvent(store, "pair", "pairing_started", `Pairing code ${challenge.code} minted — Nyra should say: "Open the Nyra app and enter ${challenge.code.split("").join(" ")}" (valid 10 minutes)`);
    return NextResponse.json({
      challenge,
      spoken: `Open the Nyra app and enter ${challenge.code.split("").join(" ")}`,
    });
  }

  if (action === "register_owner") {
    // nyra_app two-tier pairing: the owner phone announces its direct
    // glasses link (the link itself never touches the cloud). Upsert.
    const app = registerOwnerApp(store, {
      name: typeof body.name === "string" ? body.name : undefined,
      pushToken: typeof body.pushToken === "string" ? body.pushToken : undefined,
      platform: typeof body.platform === "string" ? body.platform : undefined,
    });
    addEvent(store, "pair", "owner_linked", `${app.name} is the glasses' home base (owner link announced; family codes may now be minted)`);
    return NextResponse.json({ ok: true, app, pairedApps: store.pairedApps });
  }

  if (action === "claim") {
    const code = typeof body.code === "string" ? body.code : "";
    const result = claimPairing(store, code, {
      name: typeof body.name === "string" ? body.name : undefined,
      pushToken: typeof body.pushToken === "string" ? body.pushToken : undefined,
      platform: typeof body.platform === "string" ? body.platform : undefined,
    });
    if (!result.ok) {
      addEvent(store, "pair", "pairing_failed", result.error, "warning");
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    addEvent(store, "pair", "paired", `${result.app.name} (${result.app.platform}) paired; push token ${result.app.pushToken ? "registered" : "pending"}`);
    return NextResponse.json({ ok: true, app: result.app, spoken: result.spokenLine, pairedApps: store.pairedApps });
  }

  if (action === "remove") {
    const id = typeof body.id === "string" ? body.id : "";
    const removed = removePairedApp(store, id);
    if (!removed) return NextResponse.json({ error: "no such paired app" }, { status: 404 });
    addEvent(store, "pair", "unpaired", `Paired app ${id} removed`);
    return NextResponse.json({ ok: true, pairedApps: store.pairedApps });
  }

  return NextResponse.json({ error: "action must be start | register_owner | claim | remove" }, { status: 400 });
}

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  return NextResponse.json({ pairedApps: store.pairedApps, openChallenges: store.pairings.filter((p) => !p.claimed) });
}
