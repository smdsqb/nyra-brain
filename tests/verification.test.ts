/**
 * tests/verification.test.ts — the 10-case pill-verification test matrix.
 *
 * Run: npm test   (tsx --test tests/*.test.ts)
 *
 * The matrix (from the product brief):
 *  1. correct bottle          -> CONFIRM (dose recorded, haptic, family notified)
 *  2. wrong bottle            -> WARN_AND_STOP (refuse loudly, family notified critical)
 *  3. wrong strength          -> WARN_AND_STOP
 *  4. expired                 -> WARN_AND_STOP
 *  5. blurry photo            -> NEED_BETTER_PHOTO once, retry succeeds
 *  6. two bottles in frame    -> WAIT_FOR_BOTTLE (ask for a single bottle)
 *  7. no bottle shown         -> NEED_BETTER_PHOTO once, then abort
 *  8. dose already taken      -> WARN_AND_STOP (duplicate)
 *  9. evening bottle at morning dose -> warn + explicit confirm gate
 * 10. schedule empty          -> calm "nothing scheduled", no capture
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BURST_FRAMES,
  RETRY_BUDGET,
  createSession,
  doseKeyOf,
  doseWindowOfHour,
  matchLabel,
  normalizeDrugName,
  parseStrengthMg,
  transition,
  type MatchResult,
  type VerificationContext,
  type VerificationEffect,
  type VerificationEvent,
  type VerificationSession,
} from "../lib/verification";
import type { LabelParse, ScheduleItem } from "../lib/types";

const NOW = "2026-12-19T10:00:00.000Z"; // morning of 2026-12-19

const SCHEDULE: ScheduleItem[] = [
  {
    id: "m1",
    drugGeneric: "metformin",
    brandAliases: ["Glycomet", "Glucophage"],
    strengthMg: 500,
    form: "tablet",
    times: ["morning", "evening"],
    courseEndDate: "2027-06-30",
  },
  {
    id: "t1",
    drugGeneric: "telmisartan",
    brandAliases: ["Telma 40"],
    strengthMg: 40,
    form: "tablet",
    times: ["morning"],
    courseEndDate: "2027-06-30",
  },
];

function ctx(overrides: Partial<VerificationContext> = {}): VerificationContext {
  return {
    schedule: SCHEDULE,
    nowISO: NOW,
    doseWindow: "morning",
    doseTakenKeys: [],
    ...overrides,
  };
}

function blankSession(now: string = NOW): VerificationSession {
  return createSession(now);
}

function run(session: VerificationSession, events: VerificationEvent[], context: VerificationContext): { session: VerificationSession; effects: VerificationEffect[]; match: MatchResult | null } {
  let s = session;
  const allEffects: VerificationEffect[] = [];
  let match: MatchResult | null = null;
  for (const event of events) {
    const result = transition(s, event, context);
    s = result.session;
    allEffects.push(...result.effects);
    if (result.match) match = result.match;
  }
  return { session: s, effects: allEffects, match };
}

function label(overrides: Partial<LabelParse> = {}): LabelParse {
  return {
    drug_name: "Glycomet 500",
    strength_text: "500 mg",
    expiry_date: "2027-08-01",
    multiple_bottles: false,
    bottle_visible: true,
    image_quality: "good",
    ...overrides,
  };
}

function speakTexts(effects: VerificationEffect[]): string[] {
  return effects.filter((e): e is Extract<VerificationEffect, { kind: "speak" }> => e.kind === "speak").map((e) => e.text);
}

function notifyTypes(effects: VerificationEffect[]): string[] {
  return effects.filter((e): e is Extract<VerificationEffect, { kind: "notify" }> => e.kind === "notify").map((e) => e.notificationType);
}

describe("pure helpers", () => {
  it("normalizes drug names", () => {
    assert.equal(normalizeDrugName("  Glyco-Met 500 "), "glycomet500");
  });

  it("parses strengths: mg, g, mcg; rejects IU", () => {
    assert.equal(parseStrengthMg("500 mg"), 500);
    assert.equal(parseStrengthMg("500mg"), 500);
    assert.equal(parseStrengthMg("0.5 g"), 500);
    assert.equal(parseStrengthMg("750 mcg"), 1);
    assert.equal(parseStrengthMg("10 IU"), null);
    assert.equal(parseStrengthMg(""), null);
  });

  it("dose window follows wall clock", () => {
    assert.equal(doseWindowOfHour(9), "morning");
    assert.equal(doseWindowOfHour(12), "evening");
    assert.equal(doseWindowOfHour(21), "evening");
  });

  it("dose keys are stable", () => {
    assert.equal(doseKeyOf("metformin", 500, "morning", "2026-12-19"), "metformin:500:morning:2026-12-19");
  });

  it("fuzzy-matches brand and generic names", () => {
    const m = matchLabel(label({ drug_name: "Glucophage" }), ctx());
    assert.equal(m.decision, "MATCH");
    assert.equal(m.matchedItem?.drugGeneric, "metformin");
  });
});

describe("10-case pill-verification matrix", () => {
  it("case 1: correct bottle -> CONFIRM (dose recorded, haptic, family notified)", () => {
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label() }], ctx());
    assert.equal(r.match?.decision, "MATCH");
    assert.equal(r.session.state, "CLOSED");
    assert.ok(r.effects.some((e) => e.kind === "haptic"), "haptic effect fired");
    assert.ok(notifyTypes(r.effects).includes("dose_taken"), "family notified dose_taken");
    assert.ok(r.effects.some((e) => e.kind === "record_dose_taken" && e.key === "metformin:500:morning:2026-12-19"));
    const spoken = speakTexts(r.effects).join(" ");
    assert.ok(/metformin 500 mg/i.test(spoken), `confirmation spoken: ${spoken}`);
    assert.ok(!notifyTypes(r.effects).includes("medication_warning"));
  });

  it("case 2: wrong bottle -> WARN_AND_STOP + critical family notification", () => {
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ drug_name: "Atorvastatin", strength_text: "10 mg" }) }], ctx());
    assert.equal(r.match?.decision, "WRONG_DRUG");
    assert.equal(r.session.state, "WARN_AND_STOP");
    const spoken = speakTexts(r.effects).join(" ");
    assert.ok(/stop/i.test(spoken), "refusal spoken loudly");
    const warns = r.effects.filter((e): e is Extract<VerificationEffect, { kind: "notify" }> => e.kind === "notify" && e.notificationType === "medication_warning");
    assert.equal(warns.length, 1);
    assert.equal(warns[0]?.severity, "critical");
    assert.ok(!r.effects.some((e) => e.kind === "record_dose_taken"), "no dose recorded");
  });

  it("case 3: wrong strength -> WARN_AND_STOP", () => {
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ drug_name: "Glycomet", strength_text: "1000 mg" }) }], ctx());
    assert.equal(r.match?.decision, "WRONG_STRENGTH");
    assert.equal(r.session.state, "WARN_AND_STOP");
    assert.ok(speakTexts(r.effects).join(" ").includes("wrong strength"));
    assert.ok(!r.effects.some((e) => e.kind === "record_dose_taken"));
  });

  it("case 4: expired -> WARN_AND_STOP", () => {
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ expiry_date: "2026-12-18" }) }], ctx());
    assert.equal(r.match?.decision, "EXPIRED");
    assert.equal(r.session.state, "WARN_AND_STOP");
    assert.ok(/expired/i.test(speakTexts(r.effects).join(" ")));
    assert.ok(notifyTypes(r.effects).includes("medication_warning"));
  });

  it("case 5: blurry photo -> NEED_BETTER_PHOTO once, retry succeeds", () => {
    const s0 = blankSession();
    const r1 = run(s0, [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ image_quality: "blurry" }) }], ctx());
    assert.equal(r1.session.state, "NEED_BETTER_PHOTO");
    assert.equal(r1.session.retriesLeft, RETRY_BUDGET - 1);
    assert.ok(/hold the bottle/i.test(speakTexts(r1.effects).join(" ")));

    const r2 = run(r1.session, [{ type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label() }], ctx());
    assert.equal(r2.match?.decision, "MATCH");
    assert.equal(r2.session.state, "CLOSED");
    assert.ok(r2.effects.some((e) => e.kind === "haptic"));
    // exactly RETRY_BUDGET (=1) retry consumed
    assert.equal(r1.session.retriesLeft, 0);
  });

  it("case 6: two bottles in frame -> WAIT_FOR_BOTTLE, asks for a single bottle", () => {
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ multiple_bottles: true }) }], ctx());
    assert.equal(r.session.state, "WAIT_FOR_BOTTLE");
    assert.ok(/more than one bottle/i.test(speakTexts(r.effects).join(" ")));
    // retries untouched: the single-bottle re-ask is not a photo retry
    assert.equal(r.session.retriesLeft, RETRY_BUDGET);
    // continuing the flow with a single bottle succeeds
    const r2 = run(r.session, [{ type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label() }], ctx());
    assert.equal(r2.match?.decision, "MATCH");
    assert.equal(r2.session.state, "CLOSED");
  });

  it("case 7: no bottle shown -> one polite retry, then abort + family notified", () => {
    const r1 = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ bottle_visible: false }) }], ctx());
    assert.equal(r1.session.state, "NEED_BETTER_PHOTO");
    const r2 = run(r1.session, [{ type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ bottle_visible: false }) }], ctx());
    assert.equal(r2.session.state, "CLOSED");
    assert.ok(notifyTypes(r2.effects).includes("verification_aborted"));
    assert.ok(!r2.effects.some((e) => e.kind === "record_dose_taken"));
    assert.ok(/cannot see the bottle|do not see the bottle/i.test(speakTexts(r2.effects).join(" ")));
  });

  it("case 8: dose already taken -> WARN_AND_STOP (duplicate refused)", () => {
    const taken = ctx({ doseTakenKeys: ["metformin:500:morning:2026-12-19"] });
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label() }], taken);
    assert.equal(r.match?.decision, "DUPLICATE_DOSE");
    assert.equal(r.session.state, "WARN_AND_STOP");
    assert.ok(/already taken this dose/i.test(speakTexts(r.effects).join(" ")));
    const warns = r.effects.filter((e): e is Extract<VerificationEffect, { kind: "notify" }> => e.kind === "notify" && e.notificationType === "medication_warning");
    assert.equal(warns[0]?.severity, "critical");
    assert.ok(!r.effects.some((e) => e.kind === "record_dose_taken"));
  });

  it("case 9: evening bottle at morning dose -> warn + explicit confirm gate", () => {
    // Telmisartan is morning-only; verify during the evening window.
    const evening = ctx({ doseWindow: "evening" });
    const r1 = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ drug_name: "Telma 40", strength_text: "40 mg" }) }], evening);
    assert.equal(r1.match?.decision, "WRONG_TIME");
    assert.equal(r1.session.state, "CONFIRM");
    assert.ok(/morning medicine/i.test(speakTexts(r1.effects).join(" ")));
    assert.ok(notifyTypes(r1.effects).includes("medication_warning"));
    assert.ok(!r1.effects.some((e) => e.kind === "record_dose_taken"), "nothing recorded until user confirms");
    // user confirms -> recorded + haptic
    const r2 = run(r1.session, [{ type: "USER_CONFIRMED", confirmed: true }], evening);
    assert.equal(r2.session.state, "CLOSED");
    assert.ok(r2.effects.some((e) => e.kind === "haptic"));
    assert.ok(notifyTypes(r2.effects).includes("dose_taken"));
    // user declines -> skipped, nothing recorded
    const r3 = run(r1.session, [{ type: "USER_CONFIRMED", confirmed: false }], evening);
    assert.equal(r3.session.state, "CLOSED");
    assert.ok(notifyTypes(r3.effects).includes("dose_skipped"));
    assert.ok(!r3.effects.some((e) => e.kind === "record_dose_taken"));
  });

  it("case 10: schedule empty -> calm message, no capture, closed", () => {
    const r = run(blankSession(), [{ type: "START" }], ctx({ schedule: [] }));
    assert.equal(r.session.state, "CLOSED");
    assert.ok(/nothing scheduled/i.test(speakTexts(r.effects).join(" ")));
    assert.ok(!r.effects.some((e) => e.kind === "capture_frames"));
    assert.ok(!r.effects.some((e) => e.kind === "notify"));
  });
});

describe("robustness edges", () => {
  it("unreadable strength retries once then WARN_AND_STOP", () => {
    const r1 = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ strength_text: "strong" }) }], ctx());
    assert.equal(r1.session.state, "NEED_BETTER_PHOTO");
    const r2 = run(r1.session, [{ type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "LABEL_PARSED", label: label({ strength_text: "strong" }) }], ctx());
    assert.equal(r2.session.state, "WARN_AND_STOP");
    assert.ok(notifyTypes(r2.effects).includes("medication_warning"));
  });

  it("PARSE_FAILED twice aborts with a family notification", () => {
    const r1 = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "PARSE_FAILED", reason: "blurry" }], ctx());
    assert.equal(r1.session.state, "NEED_BETTER_PHOTO");
    const r2 = run(r1.session, [{ type: "BOTTLE_SHOWN" }, { type: "FRAMES_CAPTURED" }, { type: "PARSE_FAILED", reason: "still blurry" }], ctx());
    assert.equal(r2.session.state, "CLOSED");
    assert.ok(notifyTypes(r2.effects).includes("verification_aborted"));
  });

  it("CANCEL closes the machine calmly from any active state", () => {
    const r = run(blankSession(), [{ type: "START" }, { type: "CANCEL" }], ctx());
    assert.equal(r.session.state, "CLOSED");
    assert.ok(/leave the medicines/i.test(speakTexts(r.effects).join(" ")));
  });

  it("out-of-order events are ignored without crashing", () => {
    const r = run(blankSession(), [{ type: "LABEL_PARSED", label: label() }, { type: "USER_CONFIRMED", confirmed: true }], ctx());
    assert.equal(r.session.state, "IDLE");
    assert.ok(r.session.lastError !== null);
  });

  it("burst size and retry budget match the spec constants", () => {
    assert.equal(BURST_FRAMES, 3);
    assert.equal(RETRY_BUDGET, 1);
    const r = run(blankSession(), [{ type: "START" }, { type: "BOTTLE_SHOWN" }], ctx());
    const capture = r.effects.find((e) => e.kind === "capture_frames");
    assert.ok(capture && capture.kind === "capture_frames" && capture.count === 3);
  });
});
