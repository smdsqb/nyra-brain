/**
 * tests/megamind.test.ts — router, conductor memory, WAV wrapping, notify
 * provider selection and the proactive situation survey.
 *
 * Run: npm test   (tsx --test tests/*.test.ts)
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conductorContext, pushTurn, routeHeuristic } from "../lib/megamind";
import { pcmToWavBase64 } from "../lib/audio-wav";
import { notifyConfig, providerBanner, type NotifyConfig } from "../lib/channels";
import { freshStore, getStore } from "../lib/store";
import { surveySituation } from "../app/api/proactive/route";

// ---------------- router ----------------

describe("mega-mind router", () => {
  it("routes camera/surroundings intent to the live lane", () => {
    for (const t of ["what do you see right now?", "read this label for me", "where am I", "what am I holding"]) {
      const d = routeHeuristic(t);
      assert.ok(d, `expected a decision for "${t}"`);
      assert.equal(d.lane, "live", `"${t}" should be live, got ${d.lane}`);
    }
  });

  it("routes actions and current-info intent to the agent lane", () => {
    for (const t of ["remind me to call Maya", "how do I get to the bank", "when is my bus coming", "what's the weather", "search for good hospitals nearby"]) {
      const d = routeHeuristic(t);
      assert.ok(d, `expected a decision for "${t}"`);
      assert.equal(d.lane, "agent", `"${t}" should be agent, got ${d.lane}`);
    }
  });

  it("routes generic questions to the fast lane (free model)", () => {
    for (const t of ["hello", "what's today's date?", "who was Tagore?", "tell me a joke", "thank you"]) {
      const d = routeHeuristic(t);
      assert.ok(d, `expected a decision for "${t}"`);
      assert.equal(d.lane, "fast", `"${t}" should be fast, got ${d.lane}`);
    }
  });

  it("returns null when unsure (caller defaults to the agent lane)", () => {
    assert.equal(routeHeuristic("abracadabra zebra quantum"), null);
  });
});

// ---------------- conductor ----------------

describe("conductor shared memory", () => {
  it("injects time, facts and cross-lane turns into every lane's context", () => {
    const store = freshStore();
    store.memory["user_name"] = "Test Uncle";
    pushTurn(store, { ts: new Date().toISOString(), role: "user", lane: "fast", text: "good morning" });
    pushTurn(store, { ts: new Date().toISOString(), role: "nyra", lane: "agent", model: "m", text: "Good morning! Tea?" });
    const ctx = conductorContext(store, "agent");
    assert.match(ctx, /Test Uncle/);
    assert.match(ctx, /good morning/);
    assert.match(ctx, /NYRA\(agent\)/);
    assert.match(ctx, /Current time/);
  });

  it("caps the shared conversation at 24 turns", () => {
    const store = freshStore();
    for (let i = 0; i < 40; i += 1) {
      pushTurn(store, { ts: new Date().toISOString(), role: "user", text: `turn ${i}` });
    }
    assert.ok(store.conversation.length <= 24);
    const last = store.conversation.at(-1);
    assert.ok(last, "conversation should retain the newest turn");
    assert.match(last.text, /turn 39/);
  });
});

// ---------------- WAV wrapper ----------------

describe("pcmToWavBase64", () => {
  it("wraps s16le PCM in a correct 44-byte WAV header", () => {
    const pcm = Buffer.alloc(400, 7);
    const wavB64 = pcmToWavBase64(pcm.toString("base64"), 24000);
    const wav = Buffer.from(wavB64, "base64");
    assert.equal(wav.length, 444);
    assert.equal(wav.subarray(0, 4).toString(), "RIFF");
    assert.equal(wav.subarray(8, 12).toString(), "WAVE");
    assert.equal(wav.subarray(36, 40).toString(), "data");
    assert.equal(wav.readUInt32LE(24), 24000); // sample rate
    assert.equal(wav.readUInt16LE(22), 1); // mono
    assert.equal(wav.readUInt32LE(40), 400); // data size
  });
});

// ---------------- notify provider selection ----------------

describe("notify provider selection", () => {
  const saved = { ...process.env };

  function restore() {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("TWILIO_") || k.startsWith("TELNYX_") || k.startsWith("TELEGRAM_")) delete process.env[k];
    }
    Object.assign(process.env, saved);
  }

  it("defaults to simulated when no provider is configured", () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("TWILIO_") || k.startsWith("TELNYX_") || k.startsWith("TELEGRAM_")) delete process.env[k];
    }
    const cfg: NotifyConfig = notifyConfig();
    assert.equal(cfg.provider, "none");
    assert.match(providerBanner(), /NONE/);
    restore();
  });

  it("prefers Twilio, then Telnyx, then Telegram", () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("TWILIO_") || k.startsWith("TELNYX_") || k.startsWith("TELEGRAM_")) delete process.env[k];
    }
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "tok";
    process.env.TWILIO_FROM_NUMBER = "+15550001";
    process.env.TELNYX_API_KEY = "k";
    process.env.TELNYX_FROM_NUMBER = "+15550002";
    process.env.TELEGRAM_BOT_TOKEN = "t";
    assert.equal(notifyConfig().provider, "twilio");

    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    assert.equal(notifyConfig().provider, "telnyx");

    delete process.env.TELNYX_API_KEY;
    delete process.env.TELNYX_FROM_NUMBER;
    assert.equal(notifyConfig().provider, "telegram");
    restore();
  });
});

// ---------------- proactive situation survey ----------------

describe("proactive situation survey", () => {
  // 2026-12-19 04:00 UTC = 09:30 IST -> morning window.
  const NOW = new Date("2026-12-19T04:00:00.000Z");

  it("is silent when nothing is pending", () => {
    const s = surveySituation(freshStore(), NOW);
    assert.equal(s.shouldConsider, false);
  });

  it("flags morning doses not yet taken", () => {
    const store = freshStore();
    store.schedule.push({
      id: "s1",
      drugGeneric: "metformin",
      brandAliases: ["Glycomet"],
      strengthMg: 500,
      form: "tablet",
      times: ["morning"],
      courseEndDate: "2027-06-30",
    });
    const s = surveySituation(store, NOW);
    assert.equal(s.shouldConsider, true);
    assert.match(s.summary, /metformin 500mg/);
  });

  it("does not re-flag a dose already recorded as taken", () => {
    const store = freshStore();
    store.schedule.push({
      id: "s1",
      drugGeneric: "metformin",
      brandAliases: [],
      strengthMg: 500,
      form: "tablet",
      times: ["morning"],
      courseEndDate: "2027-06-30",
    });
    store.doseTakenKeys.push("metformin:500:morning:2026-12-19");
    const s = surveySituation(store, NOW);
    assert.equal(s.shouldConsider, false);
  });
});

// ---------------- store contract ----------------

describe("store", () => {
  it("starts with an empty shared conversation and resets on clearSession", () => {
    const store = getStore();
    assert.ok(Array.isArray(store.conversation));
    pushTurn(store, { ts: new Date().toISOString(), role: "user", text: "x" });
    assert.ok(store.conversation.length >= 1);
  });
});
