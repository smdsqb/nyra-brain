/**
 * lib/household.ts — household accounts for the companion app.
 *
 * The family app signs in with a SIX-DIGIT HOUSEHOLD CODE (the same shape as
 * the pairing code: the human carries the secret, nothing to type beyond six
 * digits). One household per deployment — this brain IS the family's Nyra;
 * the device-contract endpoints (schedule, contacts, verification, ...) are
 * the glasses' surface and stay as they are.
 *
 *   register  (first run only)  -> household + code + session token
 *   login     {code}            -> session token (30-day TTL)
 *   session   (Bearer)          -> verify a stored token at app start
 *   logout    (Bearer)          -> revoke one session
 *
 * Hygiene:
 *   - the code and every session token are stored HASHED (sha-256); the
 *     plain code is shown exactly once, at registration.
 *   - login is throttled: 10 wrong attempts lock the door for 15 minutes
 *     (calm, honest lockout message — no account-existence oracles).
 *   - tokens come from webcrypto (never Math.random), mirroring pairing.ts.
 */

import { webcrypto } from "node:crypto";
import { createHash } from "node:crypto";
import { nextId, type NyraStore } from "./store";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days
export const MAX_LOGIN_ATTEMPTS = 10;
export const LOGIN_LOCKOUT_MS = 15 * 60_000; // 15 minutes

export interface HouseholdRecord {
  id: string;
  /** Free-text label the family chose at registration ("The Sharma home"). */
  name: string;
  createdAt: string;
  /** sha-256 of the six-digit household code (plain code never stored). */
  codeHash: string;
  failedAttempts: number;
  lockedUntil: string | null;
}

export interface HouseholdSession {
  id: string;
  /** sha-256 of the bearer token. */
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  /** Human label of the device that logged in ("Maya's phone"). */
  deviceName: string | null;
}

export interface HouseholdPublic {
  id: string;
  name: string;
  createdAt: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Six-digit, zero-padded, crypto-random — same generator family as pairing. */
export function generateHouseholdCode(): string {
  const buf = new Uint32Array(1);
  webcrypto.getRandomValues(buf);
  return String((buf[0] ?? 0) % 1_000_000).padStart(6, "0");
}

/** 256-bit session token, hex-encoded. */
export function generateSessionToken(): string {
  const buf = new Uint8Array(32);
  webcrypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function publicHousehold(h: HouseholdRecord): HouseholdPublic {
  return { id: h.id, name: h.name, createdAt: h.createdAt };
}

export function hashHouseholdCode(code: string): string {
  return sha256(code.replace(/\D/g, ""));
}

export function hashSessionToken(token: string): string {
  return sha256(token.trim());
}

export type RegisterResult =
  | { ok: true; household: HouseholdPublic; code: string; token: string }
  | { ok: false; error: string; conflict?: boolean };

/**
 * Create THE household for this deployment. Only allowed while none exists —
 * a deployment that already has a household refuses with an honest conflict
 * message instead of overwriting it.
 */
export function registerHousehold(
  store: NyraStore,
  opts: { name?: string } = {},
  now = new Date(),
): RegisterResult {
  if (store.household) {
    return {
      ok: false,
      conflict: true,
      error: "this deployment already has a household — sign in with its six-digit code",
    };
  }
  const name = opts.name?.trim() || "our home";
  const code = generateHouseholdCode();
  const record: HouseholdRecord = {
    id: nextId("hh"),
    name: name.slice(0, 60),
    createdAt: now.toISOString(),
    codeHash: hashHouseholdCode(code),
    failedAttempts: 0,
    lockedUntil: null,
  };
  store.household = record;
  const token = createSession(store, record.id, { deviceName: "first device" }, now);
  return { ok: true, household: publicHousehold(record), code, token };
}

/** Is the door currently locked, and until when (null = open). */
export function lockoutRemaining(h: HouseholdRecord, now: Date): number | null {
  if (!h.lockedUntil) return null;
  const until = new Date(h.lockedUntil).getTime();
  return until > now.getTime() ? until : null;
}

export type LoginResult =
  | { ok: true; household: HouseholdPublic; token: string }
  | { ok: false; error: string; status: 401 | 429 };

/** Six-digit code -> session token. Wrong codes count toward a calm lockout. */
export function loginWithCode(
  store: NyraStore,
  code: string,
  opts: { deviceName?: string } = {},
  now = new Date(),
): LoginResult {
  const h = store.household;
  if (!h) {
    return { ok: false, status: 401, error: "no household exists on this deployment yet — register first" };
  }
  const locked = lockoutRemaining(h, now);
  if (locked !== null) {
    const minutes = Math.max(1, Math.ceil((locked - now.getTime()) / 60_000));
    return { ok: false, status: 429, error: `too many attempts — try again in ${minutes} minute${minutes === 1 ? "" : "s"}` };
  }
  const clean = code.replace(/\D/g, "");
  if (clean.length !== 6) {
    return { ok: false, status: 401, error: "the code is six digits" };
  }
  if (hashHouseholdCode(clean) !== h.codeHash) {
    h.failedAttempts += 1;
    if (h.failedAttempts >= MAX_LOGIN_ATTEMPTS) {
      h.lockedUntil = new Date(now.getTime() + LOGIN_LOCKOUT_MS).toISOString();
      h.failedAttempts = 0;
    }
    return { ok: false, status: 401, error: "the code does not match this household" };
  }
  h.failedAttempts = 0;
  h.lockedUntil = null;
  const token = createSession(store, h.id, { deviceName: opts.deviceName }, now);
  return { ok: true, household: publicHousehold(h), token };
}

export function createSession(
  store: NyraStore,
  householdId: string,
  opts: { deviceName?: string } = {},
  now = new Date(),
): string {
  const token = generateSessionToken();
  store.sessions.push({
    id: nextId("sess"),
    tokenHash: hashSessionToken(token),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
    deviceName: opts.deviceName?.trim()?.slice(0, 60) || null,
  });
  // Prune expired sessions opportunistically; cap the list.
  store.sessions = store.sessions.filter((s) => new Date(s.expiresAt).getTime() > now.getTime());
  if (store.sessions.length > 50) store.sessions.splice(0, store.sessions.length - 50);
  void householdId; // single-household deployment; kept for future multi-tenant
  return token;
}

export type SessionCheck =
  | { ok: true; session: HouseholdSession }
  | { ok: false; error: string; status: 401 };

/**
 * Verify an `Authorization: Bearer <token>` header. Accepts the raw header or
 * a bare token so tests and future transports stay simple.
 */
export function verifySessionToken(
  store: NyraStore,
  authHeader: string | null | undefined,
  now = new Date(),
): SessionCheck {
  const token = authHeader?.trim().replace(/^Bearer\s+/i, "") ?? "";
  if (!token) return { ok: false, status: 401, error: "missing bearer token" };
  const hash = hashSessionToken(token);
  const session = store.sessions.find((s) => s.tokenHash === hash);
  if (!session) return { ok: false, status: 401, error: "unknown session — sign in again" };
  if (new Date(session.expiresAt).getTime() <= now.getTime()) {
    store.sessions = store.sessions.filter((s) => s !== session);
    return { ok: false, status: 401, error: "session expired — sign in again" };
  }
  return { ok: true, session };
}

/** Revoke the session a bearer token belongs to. */
export function revokeSession(store: NyraStore, authHeader: string | null | undefined, now = new Date()): boolean {
  const token = authHeader?.trim().replace(/^Bearer\s+/i, "") ?? "";
  if (!token) return false;
  const hash = hashSessionToken(token);
  const before = store.sessions.length;
  store.sessions = store.sessions.filter(
    (s) => !(s.tokenHash === hash && new Date(s.expiresAt).getTime() > now.getTime()),
  );
  return store.sessions.length < before;
}

/**
 * The trust-product forget: remove one memory key for good. Returns false
 * when the key was never there (the route answers 404 honestly).
 */
export function forgetMemory(store: NyraStore, key: string): boolean {
  const clean = key.trim().toLowerCase().replace(/\s+/g, "_");
  if (!clean || !(clean in store.memory)) return false;
  delete store.memory[clean];
  return true;
}
