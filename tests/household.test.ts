/**
 * tests/household.test.ts — household accounts: registration, code login,
 * lockout, session lifecycle, the memory FORGET endpoint logic. Pure logic,
 * no network.
 *
 * Run: npm test   (tsx --test tests/*.test.ts)
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createSession,
  forgetMemory,
  generateHouseholdCode,
  hashSessionToken,
  loginWithCode,
  registerHousehold,
  revokeSession,
  verifySessionToken,
} from "../lib/household";
import { freshStore } from "../lib/store";

describe("household code generation", () => {
  it("returns six-digit, zero-padded codes", () => {
    for (let i = 0; i < 50; i += 1) {
      const code = generateHouseholdCode();
      assert.match(code, /^\d{6}$/);
    }
  });

  it("never stores the plain code — only its hash", () => {
    const store = freshStore();
    const result = registerHousehold(store, { name: "the home" });
    assert.ok(result.ok);
    const serialized = JSON.stringify(store.household);
    assert.ok(!serialized.includes(result.code), "the plain code must not appear in the persisted record");
  });
});

describe("registration", () => {
  it("creates one household, a code and a working session token", () => {
    const store = freshStore();
    const result = registerHousehold(store, { name: "the home" });
    assert.ok(result.ok);
    assert.match(result.code, /^\d{6}$/);
    assert.equal(store.household?.name, "the home");

    const check = verifySessionToken(store, `Bearer ${result.token}`);
    assert.ok(check.ok);
  });

  it("refuses a second household with an honest conflict", () => {
    const store = freshStore();
    registerHousehold(store, {});
    const second = registerHousehold(store, { name: "another home" });
    assert.equal(second.ok, false);
    assert.ok(second.conflict);
    assert.match(second.error, /already has a household/);
  });

  it("defaults the name when none is given", () => {
    const store = freshStore();
    const result = registerHousehold(store, {});
    assert.ok(result.ok);
    assert.equal(store.household?.name, "our home");
  });
});

describe("login", () => {
  it("the correct code signs a device in", () => {
    const store = freshStore();
    const reg = registerHousehold(store, {});
    assert.ok(reg.ok);
    const login = loginWithCode(store, reg.code, { deviceName: "test phone" });
    assert.ok(login.ok);
    assert.equal(login.household.id, store.household?.id);
    const check = verifySessionToken(store, `Bearer ${login.token}`);
    assert.ok(check.ok);
    assert.equal(check.session.deviceName, "test phone");
  });

  it("ignores spaces and dashes in the code", () => {
    const store = freshStore();
    const reg = registerHousehold(store, {});
    assert.ok(reg.ok);
    const spaced = loginWithCode(store, reg.code.split("").join(" "));
    assert.ok(spaced.ok);
  });

  it("rejects wrong and malformed codes with the exact calm errors", () => {
    const store = freshStore();
    registerHousehold(store, {});
    const wrong = loginWithCode(store, "000000");
    assert.equal(wrong.ok, false);
    assert.equal(wrong.status, 401);
    assert.match(wrong.error, /does not match/);
    const short = loginWithCode(store, "123");
    assert.equal(short.ok, false);
    assert.match(short.error, /six digits/);
  });

  it("locks the door after ten wrong attempts, then unlocks after the window", () => {
    const store = freshStore();
    const reg = registerHousehold(store, {});
    assert.ok(reg.ok);
    const t0 = new Date("2026-12-19T10:00:00.000Z");
    for (let i = 0; i < 10; i += 1) {
      const attempt = loginWithCode(store, "000000", {}, t0);
      assert.equal(attempt.ok, false);
    }
    const locked = loginWithCode(store, reg.code, {}, new Date(t0.getTime() + 60_000));
    assert.equal(locked.ok, false);
    assert.equal(locked.status, 429);
    assert.match(locked.error, /too many attempts/);
    // After 16 minutes the correct code works again.
    const after = loginWithCode(store, reg.code, {}, new Date(t0.getTime() + 16 * 60_000));
    assert.ok(after.ok);
  });

  it("tells the truth when no household exists yet", () => {
    const store = freshStore();
    const login = loginWithCode(store, "123456");
    assert.equal(login.ok, false);
    assert.match(login.error, /no household exists/);
  });
});

describe("sessions", () => {
  it("expire after 30 days and are then rejected", () => {
    const store = freshStore();
    const token = createSession(store, "hh_test", {});
    const now = new Date();
    assert.ok(verifySessionToken(store, `Bearer ${token}`, now).ok);
    const later = new Date(now.getTime() + 31 * 24 * 60 * 60_000);
    const expired = verifySessionToken(store, `Bearer ${token}`, later);
    assert.equal(expired.ok, false);
    assert.match(expired.error, /expired/);
  });

  it("revokes only the presented session (per-device sign out)", () => {
    const store = freshStore();
    registerHousehold(store, {});
    const a = createSession(store, "hh_test", { deviceName: "a" });
    const b = createSession(store, "hh_test", { deviceName: "b" });
    assert.equal(revokeSession(store, `Bearer ${a}`), true);
    assert.equal(verifySessionToken(store, `Bearer ${a}`).ok, false);
    assert.ok(verifySessionToken(store, `Bearer ${b}`).ok, "the other device stays signed in");
    assert.equal(revokeSession(store, null), false);
  });

  it("accepts bare tokens and rejects unknown ones", () => {
    const store = freshStore();
    const token = createSession(store, "hh_test", {});
    assert.ok(verifySessionToken(store, token).ok);
    const unknown = verifySessionToken(store, "not-a-real-token");
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /unknown session/);
    const missing = verifySessionToken(store, null);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /missing bearer/);
  });

  it("stores only hashes — a serialized dump never leaks a live token", () => {
    const store = freshStore();
    const token = createSession(store, "hh_test", {});
    assert.ok(token.length >= 64, "256-bit token, hex encoded");
    assert.ok(JSON.stringify(store.sessions).includes(hashSessionToken(token)));
    assert.ok(!JSON.stringify(store.sessions).includes(token));
  });
});

describe("forgetMemory (the trust-product delete)", () => {
  it("removes an existing key and normalizes the key the same way POST does", () => {
    const store = freshStore();
    // POST /api/memory stores keys lowercased with spaces -> underscores.
    store.memory["morning_walk"] = "around the park at 7";
    assert.equal(forgetMemory(store, "Morning Walk"), true);
    assert.deepEqual(store.memory, {});
  });

  it("reports honestly when the key was never there", () => {
    const store = freshStore();
    assert.equal(forgetMemory(store, "nothing"), false);
    assert.equal(forgetMemory(store, ""), false);
  });
});

describe("resolveDataDir (durable-store fallback)", () => {
  it("honors NYRA_DATA_DIR, prefers ./data, falls back to the temp dir", async () => {
    const { resolveDataDir } = await import("../lib/store");
    assert.equal(resolveDataDir("/tmp/cwd-x", { NYRA_DATA_DIR: "/custom/dir" }), "/custom/dir");
    assert.equal(resolveDataDir("/tmp/cwd-y", {}), path.join("/tmp/cwd-y", "data"));
    // A cwd that cannot host ./data (file in the way) falls back to tmpdir().
    const fileCwd = "/tmp/nyra-resolve-file";
    mkdirSync(fileCwd, { recursive: true });
    writeFileSync(path.join(fileCwd, "data"), "a file, not a directory");
    assert.equal(resolveDataDir(fileCwd, {}), path.join(tmpdir(), "nyra-data"));
  });
});

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
