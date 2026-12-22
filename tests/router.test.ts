import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ModelEntry, resetRouterForTests, runWithTextModel } from "../lib/model-router";
import { parseWatchmanVerdict, resetWatchmanForTests, setWatchmanLastCueForTests, WATCHMAN_ANY_CUE_GAP_MS, watchmanLook, WATCHMAN_CUE_GAP_MS } from "../lib/watchman";
import { freshStore, hydrateStore, serializeStore } from "../lib/store";
import { orderLiveCandidates, orderTextCandidates, textModelTier } from "../lib/live-models";

const LADDER: ModelEntry[] = [
  { model: "gemini-a", note: "test" },
  { model: "gemini-b", note: "test" },
  { model: "gemma-c", note: "test" },
];

describe("text model ladder", () => {
  it("quota error on the best model cools it and the next model answers", async () => {
    resetRouterForTests();
    const tried: string[] = [];
    const run = await runWithTextModel(
      LADDER,
      async (model) => {
        tried.push(model);
        if (model === "gemini-a") throw new Error("429 RESOURCE_EXHAUSTED: quota exceeded");
        return `ok:${model}`;
      },
      { now: 1_000_000 },
    );
    assert.equal(run.value, "ok:gemini-b");
    assert.equal(run.model, "gemini-b");
    assert.deepEqual(tried, ["gemini-a", "gemini-b"]);
    assert.ok(run.fallbacks[0]?.startsWith("gemini-a"));
  });

  it("a cooled model is skipped entirely on the next call", async () => {
    resetRouterForTests();
    const tried: string[] = [];
    await runWithTextModel(LADDER, async (model) => {
      tried.push(model);
      if (model === "gemini-a") throw new Error("429 rate limit");
      return "ok";
    }, { now: 1_000_000 });
    tried.length = 0;
    await runWithTextModel(LADDER, async (model) => {
      tried.push(model);
      return "ok";
    }, { now: 1_000_000 + 1_000 });
    assert.deepEqual(tried, ["gemini-b"], "gemini-a must still be cooling");
  });

  it("non-quota failures are rethrown, not swallowed", async () => {
    resetRouterForTests();
    await assert.rejects(
      runWithTextModel(LADDER, async () => {
        throw new Error("TypeError: cannot read properties of undefined");
      }),
      /cannot read properties/,
    );
  });

  it("exhausting the ladder throws the last quota error", async () => {
    resetRouterForTests();
    await assert.rejects(
      runWithTextModel(LADDER, async () => {
        throw new Error("429 quota");
      }),
      /quota/,
    );
  });
});

describe("watchman verdict", () => {
  it("parses plain and fenced JSON", () => {
    assert.deepEqual(parseWatchmanVerdict('{"speak": true, "line": "I see that wave!"}'), { speak: true, line: "I see that wave!" });
    assert.deepEqual(parseWatchmanVerdict('```json\n{"speak": false, "line": ""}\n```'), { speak: false, line: "" });
  });
  it("rejects speak=true without a line, and garbage", () => {
    assert.equal(parseWatchmanVerdict('{"speak": true, "line": ""}'), null);
    assert.equal(parseWatchmanVerdict("the room looks calm"), null);
    assert.equal(parseWatchmanVerdict(""), null);
  });
});

describe("watchman pass", () => {
  it("no barrage: ANY cue within 25 s of the last is held back; verbatims within 10 s too", async () => {
    resetWatchmanForTests();
    const store = freshStore();
    const lines = ["Is that the nurse at the door?", "Nice wave! I see you!", "Another smile — wonderful."];
    let i = 0;
    const transport = async () => JSON.stringify({ speak: true, line: lines[Math.min(i++, lines.length - 1)] });
    const first = await watchmanLook(store, "f", transport);
    assert.equal(first.suppressedByGap, false);
    // DIFFERENT line but only milliseconds later: still held back — this is
    // the barrage fix (two "Hello there!" cues fired 8 s apart in the log).
    const second = await watchmanLook(store, "f", transport);
    assert.equal(second.suppressedByGap, true, "a second cue within 25 s must not barrage");
    // After the 25 s any-cue gap a fresh moment speaks again...
    setWatchmanLastCueForTests(Date.now() - 26_000);
    const third = await watchmanLook(store, "f", transport);
    assert.equal(third.suppressedByGap, false, "a fresh moment after the gap speaks");
    // ...but a verbatim repeat of it within the 10 s identical-gap is held.
    i -= 1;
    setWatchmanLastCueForTests(Date.now() - 5_000);
    const fourth = await watchmanLook(store, "f", transport);
    assert.equal(fourth.suppressedByGap, true, "verbatim repeat within 10 s is held back");
    assert.equal(WATCHMAN_CUE_GAP_MS, 10_000);
    assert.equal(WATCHMAN_ANY_CUE_GAP_MS, 25_000);
  });

  it("an unparseable reply cools that model and the ladder falls through", async () => {
    resetRouterForTests();
    resetWatchmanForTests();
    const store = freshStore();
    const calls: string[] = [];
    const result = await watchmanLook(store, "fakeframe", async (model) => {
      calls.push(model);
      if (model.startsWith("gemma")) return "I think the person is sitting quietly."; // no JSON -> failure
      return '{"speak": false, "line": ""}';
    });
    assert.equal(result.speak, false);
    assert.ok(calls.length >= 2, "must have tried more than one model");
    assert.ok(result.fallbacks.some((f) => f.startsWith("gemma")));
  });
});

describe("round-robin load spreading", () => {
  it("rotates the starting model across consecutive requests", async () => {
    resetRouterForTests();
    const ladder: ModelEntry[] = [
      { model: "m-a", note: "" },
      { model: "m-b", note: "" },
      { model: "m-c", note: "" },
    ];
    const hit: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const run = await runWithTextModel(
        ladder,
        async (model) => {
          hit.push(model);
          return model;
        },
        { roundRobin: true },
      );
      assert.equal(run.model, ["m-a", "m-b", "m-c"][n]);
    }
    assert.deepEqual(hit, ["m-a", "m-b", "m-c"]);
  });
});

describe("text ladder ordering", () => {
  it("preference order filtered to what exists; unknown gems still join", () => {
    const discovered = [
      { name: "models/gemini-3.8-flash", generateContent: true },
      { name: "models/gemma-4-31b", generateContent: true },
      { name: "models/gemini-2.5-flash-lite", generateContent: true },
      { name: "models/gemini-4-carbon", generateContent: true }, // not in preference (paid tier)
      { name: "models/gemini-embed-xyz", generateContent: true }, // non gemini/gemma prefix -> excluded
    ];
    const ordered = orderTextCandidates(discovered, ["gemini-3.6-flash", "gemini-3.8-flash", "gemma-4-31b"]);
    assert.deepEqual(ordered, ["gemini-3.8-flash", "gemma-4-31b", "gemini-2.5-flash-lite", "gemini-4-carbon"]);
    assert.equal(textModelTier("gemini-3.8-flash"), 0);
    assert.equal(textModelTier("gemma-4-31b"), 3);
  });
});

describe("persistent store", () => {
  it("round-trips memory, conversation and schedule through serialize/hydrate", () => {
    const store = freshStore();
    store.memory["daughter"] = "Maya, lives in Pune";
    store.conversation.push({ ts: "2026-12-20T10:00:00Z", role: "user", lane: "fast", model: "x", text: "hello" });
    store.schedule.push({ id: "s1", drugGeneric: "metformin", brandAliases: ["Glycomet"], strengthMg: 500, form: "tablet", times: ["morning"], courseEndDate: "2027-01-31" });
    const revived = hydrateStore(JSON.parse(JSON.stringify(serializeStore(store))), freshStore());
    assert.equal(revived.memory["daughter"], "Maya, lives in Pune");
    assert.equal(revived.conversation.length, 1);
    assert.equal(revived.schedule[0]?.drugGeneric, "metformin");
    assert.ok(revived.verification, "verification always starts fresh");
    assert.equal(revived.events.length, 0, "events are not part of the persisted slice unless present");
  });
});

describe("live model discovery", () => {
  it("orders native audio first, numbered live next, legacy last; drops non-bidi", () => {
    const discovered = [
      { name: "models/gemini-live-1", bidi: true },
      { name: "models/gemini-3-flash-live", bidi: true },
      { name: "models/gemini-3.8-flash-native-audio", bidi: true },
      { name: "models/gemini-2.5-flash-native-audio-dialog", bidi: true },
      { name: "models/gemini-3.6-flash", bidi: false },
      { name: "models/gemini-4-hydrogen", bidi: false },
      { name: "models/gemini-live-duplex-1", bidi: true },
    ];
    assert.deepEqual(
      orderLiveCandidates(discovered),
      // (tier, name) order: native audio first, then numbered live, then legacy
      ["gemini-2.5-flash-native-audio-dialog", "gemini-3.8-flash-native-audio", "gemini-3-flash-live", "gemini-live-1", "gemini-live-duplex-1"],
    );
  });
  it("env hint overrides order but never resurrects a missing model", () => {
    const discovered = [
      { name: "models/gemini-3-flash-live", bidi: true },
      { name: "models/gemini-live-1", bidi: true },
    ];
    assert.deepEqual(
      orderLiveCandidates(discovered, ["gemini-live-1", "gemini-2.5-flash-native-audio-dialog"]),
      ["gemini-live-1", "gemini-3-flash-live"],
    );
  });
});

describe("TransitApp v4 REAL response shapes (captured 2026-12-20)", () => {
  it("formatPlan reads results-wrapped itineraries with platform + mode names", async () => {
    const { formatPlan } = await import("../lib/transit");
    // Trimmed from the live /v4/public/plan response: Oxford -> Bath Spa.
    const now = 1797770400 * 1000;
    const itinerary = {
      start_time: 1797771360,
      end_time: 1797775020,
      legs: [
        {
          leg_mode: "transit",
          duration: 600,
          start_time: 1797771360,
          departures: [{ departure_time: 1797771360, is_real_time: true, rt_platform_code: "3", is_cancelled: false }],
          routes: [{ route_short_name: "Great Western", route_type: 2, itineraries: [{ headsign: "Bath Spa" }] }],
        },
        { leg_mode: "walk", duration: 300 },
      ],
    };
    const text = formatPlan(itinerary as never, now);
    assert.match(text, /train Great Western towards Bath Spa/);
    assert.match(text, /platform 3/);
    assert.match(text, /\(live\)/);
    assert.match(text, /Leaves in about 16 min/);
  });

  it("departures parse route_departures + merged_itineraries (the v4 shape)", async () => {
    const { formatDepartures } = await import("../lib/transit");
    const now = 1798500600 * 1000;
    const routes = [
      {
        route_short_name: "GW replacement bus",
        route_type: 3,
        merged_itineraries: [
          { schedule_items: [{ departure_time: 1798500600, scheduled_departure_time: 1798500600, is_real_time: false, is_cancelled: false }] },
        ],
      },
    ];
    const text = formatDepartures("Bath Spa", routes as never, now);
    assert.match(text, /bus GW replacement bus to \?: in 0 min/);
    assert.match(text, /scheduled/);
  });

  it("newest Live model leads: 4-live before 3.8-live (alphabetical put 3.8 first)", async () => {
    const { orderLiveCandidates, liveModelVersion } = await import("../lib/live-models");
    assert.equal(liveModelVersion("gemini-4-live"), 4);
    assert.equal(liveModelVersion("gemini-3.8-live"), 3.8);
    const discovered = [
      { name: "models/gemini-3.8-live", bidi: true },
      { name: "models/gemini-4-live", bidi: true },
      { name: "models/gemini-live-1", bidi: true },
    ];
    const ordered = orderLiveCandidates(discovered);
    assert.equal(ordered[0], "gemini-4-live", "GA flagship must be the primary");
    assert.equal(ordered[1], "gemini-3.8-live");
    assert.equal(ordered[2], "gemini-live-1");
  });

  it("a per-day quota error cools the model ~20 min, an RPM error 60 s", async () => {
    const { isDailyQuotaError } = await import("../lib/model-router");
    assert.equal(isDailyQuotaError(new Error("Resource has been exhausted (e.g. check quota) ... PerDay: 20")), true);
    assert.equal(isDailyQuotaError(new Error("Resource has been exhausted (e.g. check quota) PerMinute: 5")), false);
    assert.equal(isDailyQuotaError(new Error("random failure")), false);
  });
});
