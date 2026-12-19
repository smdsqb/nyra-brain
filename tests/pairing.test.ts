/**
 * tests/pairing.test.ts — glasses <-> companion app pairing flow and the
 * transit query parser (Maps fallback origin/destination extraction).
 *
 * Run: npm test   (tsx --test tests/*.test.ts)
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claimPairing, generatePairingCode, removePairedApp, startPairing } from "../lib/pairing";
import { freshStore } from "../lib/store";
import { parseTransitQuery } from "../lib/maps";

describe("pairing code generation", () => {
  it("returns six-digit, zero-padded codes", () => {
    for (let i = 0; i < 50; i += 1) {
      const code = generatePairingCode();
      assert.match(code, /^\d{6}$/);
    }
  });
});

describe("pairing flow", () => {
  it("start -> claim binds a paired app, single-claim", () => {
    const store = freshStore();
    const challenge = startPairing(store, new Date("2026-12-19T10:00:00.000Z"));
    assert.equal(challenge.code.length, 6);
    assert.equal(challenge.claimed, false);

    const claimed = claimPairing(store, challenge.code, { name: "Maya's phone", platform: "android" }, new Date("2026-12-19T10:01:00.000Z"));
    assert.ok(claimed.ok);
    if (claimed.ok) {
      assert.equal(claimed.app.name, "Maya's phone");
      assert.match(claimed.spokenLine, /Paired/);
    }
    assert.equal(store.pairedApps.length, 1);

    // Same code cannot be claimed twice.
    const second = claimPairing(store, challenge.code);
    assert.equal(second.ok, false);
  });

  it("rejects expired, short and malformed codes", () => {
    const store = freshStore();
    const challenge = startPairing(store, new Date("2026-12-19T10:00:00.000Z"));
    const expired = claimPairing(store, challenge.code, {}, new Date("2026-12-19T10:11:00.000Z"));
    assert.equal(expired.ok, false);

    const short = claimPairing(store, "123");
    assert.equal(short.ok, false);
    const junk = claimPairing(store, "abc");
    assert.equal(junk.ok, false);
  });

  it("removes a paired app by id", () => {
    const store = freshStore();
    const challenge = startPairing(store);
    const claimed = claimPairing(store, challenge.code, { name: "Arjun's phone" });
    assert.ok(claimed.ok);
    if (!claimed.ok) return;
    assert.equal(removePairedApp(store, claimed.app.id), true);
    assert.equal(store.pairedApps.length, 0);
    assert.equal(removePairedApp(store, "nope"), false);
  });
});

describe("transit query parser", () => {
  it("extracts from/to from a natural question", () => {
    const r = parseTransitQuery("when is the next bus from Indiranagar to MG Road");
    assert.equal(r.from, "Indiranagar");
    assert.equal(r.to, "MG Road");
  });

  it("handles 'till' and falls back to the whole query as destination", () => {
    const a = parseTransitQuery("metro till Rajiv Chowk");
    assert.equal(a.from, null);
    assert.equal(a.to, "metro till Rajiv Chowk");
    const b = parseTransitQuery("bus from home to airport");
    assert.equal(b.from, "home");
    assert.equal(b.to, "airport");
  });
});
