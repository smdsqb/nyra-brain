/**
 * lib/pairing.ts — glasses <-> companion app pairing (the "why do we need
 * SMS" answer: we don't, primarily. Notifications go to the paired companion
 * app by push; SMS/Telnyx/Telegram stay as fallbacks for family members who
 * do not have the app installed).
 *
 * PAIRING FLOW (no display on the glasses, so Nyra is the screen):
 *   1. The glasses (or the harness) POST /api/pair {action:"start"}.
 *   2. The server mints a 6-digit code, valid 10 minutes, single-claim.
 *   3. Nyra SPEAKS it: "Open the Nyra app on Maya's phone and enter 482913."
 *   4. The app POSTs /api/pair {action:"claim", code, pushToken?} — the push
 *      token (FCM registration) rides along in the same call.
 *   5. Server binds a PairedApp; every notification is pushed to all paired
 *      apps from then on. Re-pairing uses a fresh code; unpairing is a
 *      server command or an app-side "remove this glasses" (action:"remove").
 *
 * The same pattern as YouTube-TV / Bluetooth pairing, chosen because the
 * glasses have no screen and no keyboard: the human reads/speaks the code.
 */

import { webcrypto } from "node:crypto";
import { nextId, type NyraStore } from "./store";
import type { PairingChallenge, PairedApp } from "./types";

export const PAIRING_TTL_MS = 10 * 60_000;
export const MAX_PAIRED_APPS = 8;

/** Six-digit code, zero-padded, from crypto randomness (not Math.random). */
export function generatePairingCode(): string {
  const buf = new Uint32Array(1);
  webcrypto.getRandomValues(buf);
  return String((buf[0] ?? 0) % 1_000_000).padStart(6, "0");
}

/** Mint a challenge. Old expired challenges are pruned opportunistically. */
export function startPairing(store: NyraStore, now = new Date()): PairingChallenge {
  store.pairings = store.pairings.filter((p) => new Date(p.expiresAt).getTime() > now.getTime());
  const challenge: PairingChallenge = {
    code: generatePairingCode(),
    pairingId: nextId("pair"),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
    claimed: false,
  };
  store.pairings.push(challenge);
  if (store.pairings.length > 20) store.pairings.splice(0, store.pairings.length - 20);
  return challenge;
}

export type ClaimResult =
  | { ok: true; app: PairedApp; spokenLine: string }
  | { ok: false; error: string };

/** Claim a code -> bind a companion app. Single-claim, TTL-checked. */
export function claimPairing(
  store: NyraStore,
  code: string,
  opts: { name?: string; pushToken?: string; platform?: string; role?: "owner" | "companion" } = {},
  now = new Date(),
): ClaimResult {
  const clean = code.replace(/\D/g, "");
  if (clean.length !== 6) return { ok: false, error: "the code is six digits" };
  const challenge = store.pairings.find((p) => p.code === clean && !p.claimed);
  if (!challenge) return { ok: false, error: "unknown or already-used code — ask Nyra for a fresh one" };
  if (new Date(challenge.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, error: "code expired — ask Nyra for a fresh one" };
  }
  if (store.pairedApps.length >= MAX_PAIRED_APPS) {
    return { ok: false, error: `at most ${MAX_PAIRED_APPS} companion apps can be paired` };
  }
  challenge.claimed = true;
  const app: PairedApp = {
    id: nextId("app"),
    name: opts.name?.trim() || "Companion app",
    pairedAt: now.toISOString(),
    pushToken: opts.pushToken?.trim() || null,
    platform: opts.platform?.trim() || "unknown",
    // A claim is ALWAYS a companion — the owner link is device-to-glasses and
    // announces itself via registerOwnerApp, never through a spoken code.
    role: opts.role === "owner" ? "companion" : "companion",
  };
  store.pairedApps.push(app);
  return {
    ok: true,
    app,
    spokenLine: `Paired. ${app.name} will now get the family notifications.`,
  };
}

/**
 * The owner phone (Dad's) announces its direct glasses link. The link itself
 * stays device-to-glasses (no cloud) — this only records presence so the
 * backend and companions know the hierarchy exists. Upsert: one owner at a
 * time; re-registration refreshes the record.
 */
export function registerOwnerApp(
  store: NyraStore,
  opts: { name?: string; pushToken?: string; platform?: string } = {},
  now = new Date(),
): PairedApp {
  const name = opts.name?.trim();
  // Re-registration of the SAME device refreshes it in place (no duplicate).
  if (name) {
    const existing = store.pairedApps.find((a) => a.name === name);
    if (existing) {
      store.pairedApps = store.pairedApps.filter((a) => a.role !== "owner" || a === existing);
      existing.role = "owner";
      existing.pushToken = opts.pushToken?.trim() || existing.pushToken;
      existing.platform = opts.platform?.trim() || existing.platform;
      return existing;
    }
  }
  // A different device takes over as owner: demote any previous owner entry.
  store.pairedApps = store.pairedApps.filter((a) => a.role !== "owner");
  const app: PairedApp = {
    id: nextId("app"),
    name: name || "Dad's phone",
    pairedAt: now.toISOString(),
    pushToken: opts.pushToken?.trim() || null,
    platform: opts.platform?.trim() || "unknown",
    role: "owner",
  };
  store.pairedApps.push(app);
  return app;
}

export function removePairedApp(store: NyraStore, id: string): boolean {
  const before = store.pairedApps.length;
  store.pairedApps = store.pairedApps.filter((a) => a.id !== id);
  return store.pairedApps.length < before;
}
