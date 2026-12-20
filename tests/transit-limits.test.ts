import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resetTransitStateForTests, transitAppAnswer, transitAppCoolingDown } from "../lib/transit";

const RES_429 = { ok: false, status: 429, headers: { get: () => "30" }, text: async () => "rate limited" };
const RES_PLAN = {
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => ({
    itineraries: [
      {
        start_time: Math.round(Date.now() / 1000) + 180,
        end_time: Math.round(Date.now() / 1000) + 1500,
        legs: [
          { leg_mode: "walk", duration: 120 },
          { leg_mode: "transit", start_time: Math.round(Date.now() / 1000) + 180, end_time: Math.round(Date.now() / 1000) + 900, duration: 720, departures: [{ departure_time: Math.round(Date.now() / 1000) + 180, is_real_time: true }], routes: [{ route_short_name: "CC17", route_mode_name: "MRT", itineraries: [{ headsign: "HarbourFront" }] }] },
        ],
      },
    ],
  }),
};

describe("TransitApp rate limiting", () => {
  it("429 -> honest note, cooldown engaged, Google fallback answers", async () => {
    resetTransitStateForTests();
    const orig = globalThis.fetch;
    let taCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL): Promise<unknown> => {
      if (String(_input).includes("transitapp.com")) taCalls += 1;
      // Anchors resolve (Nominatim); every TransitApp endpoint itself 429s.
      if (String(_input).includes("nominatim")) return { ok: true, status: 200, headers: { get: () => null }, json: async () => [{ lat: "51.752", lon: "-1.258" }] };
      return RES_429;
    }) as unknown as typeof fetch;

    try {
      const notes: string[] = [];
      const out = await transitAppAnswer("train from oxford to bath", { key: "k", base: "https://external.transitapp.com" }, notes);
      assert.equal(out, null);
      assert.ok(taCalls >= 1 && taCalls <= 2, "one attempt per journey end max before standing down");
      assert.ok(notes.some((n) => n.includes("429")));
      assert.equal(transitAppCoolingDown(), true);
      // within the cooldown window a second ask costs ZERO more requests
      const afterFirst = taCalls;
      const notes2: string[] = [];
      await transitAppAnswer("train from oxford to bath", { key: "k", base: "https://external.transitapp.com" }, notes2);
      assert.equal(taCalls, afterFirst, "cooldown window costs zero further TransitApp calls");
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("successful plan is cached: the same ask within 2 min costs zero extra calls", async () => {
    resetTransitStateForTests();
    const orig = globalThis.fetch;
    let calls = 0;
    const coord = [{ lat: "51.752", lon: "-1.258" }];
    // URL-aware mock: geocoders resolve, stop search finds a stop, plan returns a leg.
    globalThis.fetch = (async (_input: RequestInfo | URL): Promise<unknown> => {
      calls += 1;
      const url = String(_input);
      const wrap = (data: unknown) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => data });
      if (url.includes("nominatim")) return wrap(coord);
      if (url.includes("transitapp.com")) {
        if (url.includes("search_stops")) return wrap({ stops: [{ global_stop_id: "GB:OXA", stop_name: "Oxford Station" }] });
        return RES_PLAN;
      }
      if (url.includes("places.googleapis.com")) return wrap({ places: [] });
      return wrap({ status: "ZERO_RESULTS", results: [] });
    }) as unknown as typeof fetch;
    try {
      const notes: string[] = [];
      const first = await transitAppAnswer("train from oxford to bath", { key: "k", base: "https://external.transitapp.com" }, notes);
      assert.ok(first?.includes("CC17"), `expected a plan, got: ${String(first)}`);
      const afterFirst = calls;
      const notes2: string[] = [];
      const second = await transitAppAnswer("train from Oxford to Bath", { key: "k", base: "https://external.transitapp.com" }, notes2);
      assert.ok(second?.includes("CC17"));
      assert.equal(calls, afterFirst, "second identical ask served from cache");
      assert.ok(notes2.some((n) => n.includes("cached")));
    } finally {
      globalThis.fetch = orig;
    }
  });
});
