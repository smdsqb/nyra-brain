import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ModelEntry, resetRouterForTests, runWithTextModel } from "../lib/model-router";
import { parseWatchmanVerdict, resetWatchmanForTests, watchmanLook, WATCHMAN_CUE_GAP_MS } from "../lib/watchman";
import { freshStore } from "../lib/store";
import { orderLiveCandidates } from "../lib/live-models";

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
      1_000_000,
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
    }, 1_000_000);
    tried.length = 0;
    await runWithTextModel(LADDER, async (model) => {
      tried.push(model);
      return "ok";
    }, 1_000_000 + 1_000);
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
  it("first cue speaks, a second cue within 45 s is suppressed", async () => {
    resetWatchmanForTests();
    const store = freshStore();
    const transport = async () => JSON.stringify({ speak: true, line: "Is that the nurse at the door?" });
    const first = await watchmanLook(store, "fakeframe", transport);
    assert.equal(first.speak, true);
    assert.equal(first.suppressedByGap, false);
    const second = await watchmanLook(store, "fakeframe", transport);
    assert.equal(second.suppressedByGap, true, "second cue within the gap must be held back");
    assert.ok(WATCHMAN_CUE_GAP_MS >= 30_000);
  });

  it("an unparseable reply cools that model and the ladder falls through", async () => {
    resetRouterForTests();
    resetWatchmanForTests();
    const store = freshStore();
    const calls: string[] = [];
    const result = await watchmanLook(store, "fakeframe", async (model) => {
      calls.push(model);
      if (model === "gemini-3.6-flash") return "I think the person is sitting quietly."; // no JSON -> treated as failure
      return '{"speak": false, "line": ""}';
    });
    assert.equal(result.speak, false);
    assert.ok(calls.length >= 2, "must have tried more than one model");
    assert.ok(result.fallbacks.some((f) => f.startsWith("gemini-3.6-flash")));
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
