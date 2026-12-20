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
import { registerOwnerApp } from "../lib/pairing";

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

  it("'from X' without a destination is a DEPARTURES ask (to=null)", () => {
    const r = parseTransitQuery("trains from Bath");
    assert.equal(r.from, "Bath");
    assert.equal(r.to, null, "the old parser made the whole phrase a destination named 'trains from Bath'");
  });

  it("cleanStopQuery strips mode/question filler, keeps place words", async () => {
    const { cleanStopQuery } = await import("../lib/transit");
    assert.equal(cleanStopQuery("trains from Bath"), "Bath");
    assert.equal(cleanStopQuery("next buses from Oxford railway station"), "Oxford railway station");
    assert.equal(cleanStopQuery("when is my bus coming"), "when is my bus coming", "all-filler falls back to the original");
  });

  it("cleanStopQuery strips route numbers and 'bus stop' filler for geocoding", async () => {
    const { cleanStopQuery } = await import("../lib/transit");
    assert.equal(cleanStopQuery("bus 4 from Avila Gardens bus stop, Singapore"), "Avila Gardens, Singapore");
    assert.equal(cleanStopQuery("trains from Bath"), "Bath");
    assert.equal(cleanStopQuery("route 23 bus stop on High Street"), "High Street");
  });

  it("formatDepartures: past-12h ghosts filtered, >90 min shown as clock time", async () => {
    const { formatDepartures } = await import("../lib/transit");
    const now = 1798500600 * 1000;
    const routes = [
      {
        route_short_name: "7",
        route_type: 3,
        itineraries: [{ schedule_items: [{ departure_time: 1798500600 + 12149 * 60, is_cancelled: false }] }],
      },
      {
        route_short_name: "9",
        route_type: 3,
        itineraries: [{ schedule_items: [{ departure_time: 1798500600 + 95 * 60, is_cancelled: false }] }],
      },
    ];
    const text = formatDepartures("Test Stop", routes as never, now);
    assert.match(text, /9 to \?: at \d{2}:\d{2}/, "95 min out reads as a clock time, never 'in 12149 min'");
    assert.ok(!/12149/.test(text), "ghosts beyond 12 h are filtered");
  });

  it("layer-3 parsers: HERE and Transitland -> calm departure sentences", async () => {
    const { parseHereDepartures, parseTransitlandDepartures, formatThirdPartyDepartures } = await import("../lib/transit");
    const now = Date.parse("2026-12-20T05:30:00Z"); // 13:30 SGT
    const here = parseHereDepartures({
      places: [
        {
          place: { name: "Avila Gardens" },
          departures: [
            { time: "2026-12-20T05:36:00Z", headsign: "HarbourFront", platform: "B2", transport: { mode: "BUS", shortName: "4" } },
            { time: "2026-12-20T05:36:00Z", headsign: "HarbourFront", platform: "B2", transport: { mode: "BUS", shortName: "4" } },
          ],
        },
      ],
    });
    assert.equal(here.length, 2);
    const text = formatThirdPartyDepartures("Avila Gardens", here, now);
    assert.match(text, /bus 4 to HarbourFront: in 6 min, platform B2/);
    assert.match(text, /^At Avila Gardens: /);
    assert.equal(text.match(/bus 4/g)?.length, 1, "identical departures are deduped");

    // Shape verified against https://transit.land/api/v2/rest/openapi.json:
    // stops[] each carry departures[] with real-time departure.estimated_utc.
    const tl = parseTransitlandDepartures({
      stops: [
        {
          onestop_id: "s-sing~931:avila",
          stop_name: "Avila Gardens",
          platform_code: "B2",
          stop_timezone: "Asia/Singapore",
          departures: [
            {
              service_date: "2026-12-20",
              departure_time: "13:45:00",
              departure: { scheduled_utc: "2026-12-20T05:45:00Z", estimated_utc: "2026-12-20T05:47:00Z", estimated_delay: 120 },
              trip: { trip_headsign: "Woodlands", route_onestop_id: "r-sing~931:962", route: { route_short_name: "962" } },
            },
            {
              service_date: "2026-12-20",
              departure_time: "14:15:00",
              departure: { scheduled_utc: "2026-12-20T06:15:00Z" },
              trip: { trip_headsign: "HarbourFront", route_onestop_id: "r-sing~931:30", route: { route_long_name: "HarbourFront <> Jurong" } },
            },
          ],
        },
      ],
    });
    assert.equal(tl.length, 2);
    assert.equal(tl[0]?.line, "962");
    assert.equal(tl[0]?.time, "2026-12-20T05:47:00Z", "real-time estimate wins over scheduled");
    const tlText = formatThirdPartyDepartures("Avila Gardens", tl, now);
    assert.match(tlText, /transit 962 to Woodlands: in 17 min, platform B2/);
    assert.match(tlText, /transit HarbourFront <> Jurong to HarbourFront: in 45 min/, "scheduled-only leg still formats");
    // GTFS local time + timezone fallback when the feed omits UTC instants.
    const { transitlandGtfsToIso } = await import("../lib/transit");
    const iso = transitlandGtfsToIso("09:05:00", "2026-12-20", "Asia/Singapore");
    assert.equal(iso, "2026-12-20T01:05:00Z", "09:05 SGT == 01:05Z");
    assert.equal(transitlandGtfsToIso("25:30:00", "2026-12-20", "Asia/Singapore"), "2026-12-20T17:30:00Z", "GTFS >24h wraps to next day");
    assert.equal(transitlandGtfsToIso("09:05:00", "2026-12-20", undefined), null);
  });

  it("timings-for asks parse as DEPARTURES, not journeys to a fake destination", async () => {
    const { parseTransitQuery, preferredLineFromQuery } = await import("../lib/transit");
    assert.deepEqual(parseTransitQuery("train timings for Caldecott station"), { from: "Caldecott station", to: null });
    assert.deepEqual(parseTransitQuery("bus times at Serangoon interchange"), { from: "Serangoon interchange", to: null });
    assert.deepEqual(parseTransitQuery("trains from Bath"), { from: "Bath", to: null }, "plain from-rule untouched");
    assert.deepEqual(parseTransitQuery("from Tampines East Station Exit A to Avila Gardens").to, "Avila Gardens", "journeys still win");
    assert.equal(preferredLineFromQuery("bus 4 from Avila Gardens"), "4");
    assert.equal(preferredLineFromQuery("service 962A timings"), "962a");
    assert.equal(preferredLineFromQuery("trains from Bath"), null);
  });

  it("preferred route floats to the front; absent route is said honestly", async () => {
    const { formatThirdPartyDepartures } = await import("../lib/transit");
    const now = Date.parse("2026-12-20T05:30:00Z");
    const deps = [
      { mode: "transit", line: "29", headsign: "Changi Village Rd", time: "2026-12-20T05:36:00Z", platform: null },
      { mode: "transit", line: "4", headsign: "HarbourFront", time: "2026-12-20T05:44:00Z", platform: "B2" },
    ];
    const text = formatThirdPartyDepartures("Avila Gardens", deps, now, "4");
    assert.match(text, /^At Avila Gardens: transit 4 to HarbourFront/, "asked route leads");
    const absent = formatThirdPartyDepartures("Bef Jln Mariam", [
      { mode: "transit", line: "29", headsign: "Changi Village Rd", time: "2026-12-20T05:36:00Z", platform: null },
    ], now, "4");
    assert.match(absent, /Route 4 is not at this stop within the next hour/);
  });

  it("detectTravelMode reads the phrasing", async () => {
    const { detectTravelMode } = await import("../lib/maps");
    assert.equal(detectTravelMode("walk me to the pharmacy"), "WALK");
    assert.equal(detectTravelMode("how do I get to Tampines by bike"), "BICYCLE");
    assert.equal(detectTravelMode("metro from KPHB to Moosapet"), "TRANSIT");
    assert.equal(detectTravelMode("directions to 313@Somerset"), "DRIVE");
  });

  it("google.type.DateTime -> epoch ms, honoring the utcOffset duration", async () => {
    const { googleDateTimeToMs } = await import("../lib/transit");
    // 2026-12-20 14:00:00 UTC+8 ("28800s") == 06:00 UTC
    assert.equal(googleDateTimeToMs({ year: 2026, month: 12, day: 20, hours: 14, minutes: 0, seconds: 0, utcOffset: "28800s" }), Date.UTC(2026, 11, 20, 6, 0, 0));
    assert.equal(googleDateTimeToMs({ year: 2026, month: 12, day: 20, hours: 6, minutes: 30 }), Date.UTC(2026, 11, 20, 6, 30, 0));
    assert.equal(googleDateTimeToMs(undefined), null);
    assert.equal(googleDateTimeToMs({ month: 12, day: 20 }), null);
  });
});

import { formatDepartures, formatPlan } from "../lib/transit";

describe("TransitApp v4 formatters", () => {
  const NOW = 1_766_130_000_000; // fixed epoch ms
  const sec = (ms: number) => Math.round(ms / 1000);

  it("formats live departures relative to now, marking live items", () => {
    const out = formatDepartures(
      "Caldecott MRT",
      [
        {
          route_short_name: "CC17",
          route_mode_name: "MRT",
          itineraries: [
            {
              headsign: "HarbourFront",
              schedule_items: [
                { departure_time: sec(NOW + 4 * 60_000), is_real_time: true, is_cancelled: false },
                { departure_time: sec(NOW + 12 * 60_000), is_real_time: false, is_cancelled: true },
              ],
            },
          ],
        },
        {
          route_short_name: "105",
          route_mode_name: "Bus",
          itineraries: [{ headsign: "City Hall", schedule_items: [{ scheduled_departure_time: sec(NOW + 9 * 60_000), is_cancelled: false }] }],
        },
      ],
      NOW,
    );
    assert.match(out, /Caldecott MRT/);
    assert.match(out, /MRT CC17 to HarbourFront: in 4 min \(live\)/);
    assert.match(out, /Bus 105 to City Hall: in 9 min \(scheduled\)/);
    assert.ok(!out.includes("NaN"));
  });

  it("formats a journey plan with transit legs and transfers", () => {
    const out = formatPlan(
      {
        start_time: sec(NOW + 3 * 60_000),
        end_time: sec(NOW + 28 * 60_000),
        legs: [
          { leg_mode: "walk", duration: 120 },
          {
            leg_mode: "transit",
            start_time: sec(NOW + 3 * 60_000),
            end_time: sec(NOW + 20 * 60_000),
            duration: 17 * 60,
            departures: [{ departure_time: sec(NOW + 3 * 60_000), is_real_time: true }],
            routes: [{ route_short_name: "CC17", route_mode_name: "MRT", itineraries: [{ headsign: "HarbourFront" }] }],
          },
          {
            leg_mode: "transit",
            start_time: sec(NOW + 23 * 60_000),
            end_time: sec(NOW + 27 * 60_000),
            duration: 4 * 60,
            departures: [],
            routes: [{ route_short_name: "105", route_mode_name: "Bus" }],
          },
        ],
      },
      NOW,
    );
    assert.match(out, /Leaves in about 3 min/);
    assert.match(out, /25 min door to door/);
    assert.match(out, /MRT CC17 towards HarbourFront/);
    assert.match(out, /1 transfer/);
    assert.ok(!out.includes("NaN"));
  });
});

import { buildWaypoint } from "../lib/transit";

describe("Routes API (new) waypoints", () => {
  it("uses a SCALAR address string — the schema rejects an object there", () => {
    const wp = buildWaypoint({ text: "Oxford railway station" });
    assert.deepStrictEqual(wp, { address: "Oxford railway station" });
  });
  it("uses latlng when coords are known", () => {
    const wp = buildWaypoint({ coords: { lat: 51.75, lng: -1.26 }, text: "Oxford" });
    assert.deepStrictEqual(wp, { location: { latLng: { latitude: 51.75, longitude: -1.26 } } });
  });
});

describe("two-tier pairing hierarchy (nyra_app)", () => {
  it("register_owner announces the owner device; a claim can never become owner", () => {
    const store = freshStore();
    const owner = registerOwnerApp(store, { name: "Dad's phone", platform: "android" });
    assert.equal(owner.role, "owner");
    // Upsert: registering again does not duplicate.
    const again = registerOwnerApp(store, { name: "Dad's phone" });
    assert.equal(store.pairedApps.length, 1);
    assert.equal(again.id, owner.id);
    const challenge = startPairing(store);
    const claim = claimPairing(store, challenge.code, { name: "Maya's phone" });
    assert.ok(claim.ok);
    assert.equal(claim.app.role, "companion", "a claim is always a companion");
    assert.equal(store.pairedApps.filter((a) => a.role === "owner").length, 1);
    assert.equal(store.pairedApps.filter((a) => a.role === "companion").length, 1);
  });

  it("role forced to companion even if a claim asks for owner", () => {
    const store = freshStore();
    const challenge = startPairing(store);
    const claim = claimPairing(store, challenge.code, { name: "sneaky", role: "owner" });
    assert.ok(claim.ok);
    assert.equal(claim.app.role, "companion");
  });
});
