/**
 * tests/label.test.ts — the medicine-label matcher (lib/label-match.ts) and
 * the FCM HTTP v1 JWT builder (lib/fcmAuth.ts).
 *
 * The matcher's contract is SAFETY: strength mismatch, unknown medicine and
 * unreadable labels must never confirm a dose.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildJwt, resetFcmAuthForTests } from "../lib/fcmAuth";
import { matchLabelToSchedule, normalizeDrugName, parseStrengthMg } from "../lib/label-match";
import type { ScheduleItem } from "../lib/types";

const NOW = new Date("2026-12-20T10:30:00+05:30"); // 10:30 IST -> morning window

function med(overrides: Partial<ScheduleItem> = {}): ScheduleItem {
  return {
    id: "med-1",
    drugGeneric: "metformin",
    brandAliases: ["Glycomet", "Glucophage"],
    strengthMg: 500,
    form: "tablet",
    times: ["morning", "evening"],
    courseEndDate: "2027-06-30",
    ...overrides,
  };
}

describe("normalizeDrugName / parseStrengthMg", () => {
  it("strips strength, punctuation and case", () => {
    assert.equal(normalizeDrugName("  Metformin 500 MG HCl "), "metformin hcl");
    assert.equal(normalizeDrugName("GLYCOMET-GP2"), "glycomet gp");
  });
  it("parses strengths across units", () => {
    assert.equal(parseStrengthMg("500 mg"), 500);
    assert.equal(parseStrengthMg("0.5 g"), 500);
    assert.equal(parseStrengthMg("1g"), 1000);
    assert.equal(parseStrengthMg("5 ml"), null, "volume is not a strength");
    assert.equal(parseStrengthMg("no strength printed"), null);
  });
});

describe("matchLabelToSchedule — identification", () => {
  it("matches by generic name even with extra printed words", () => {
    const m = matchLabelToSchedule(
      { drug_name: "Metformin Hydrochloride", strength_text: "500 mg", expiry_date: "2027-08-01", image_quality: "good", bottle_visible: true },
      [med()],
      NOW,
    );
    assert.equal(m.matched, true);
    assert.equal(m.via, "generic");
    assert.equal(m.strengthOk, true);
    assert.equal(m.expired, false);
    assert.match(m.line, /metformin 500 mg tablet/);
    assert.match(m.line, /morning schedule/);
  });

  it("matches a brand alias and says which", () => {
    const m = matchLabelToSchedule(
      { drug_name: "Glycomet", strength_text: "500 mg", expiry_date: null, image_quality: "good", bottle_visible: true },
      [med()],
      NOW,
    );
    assert.equal(m.matched, true);
    assert.equal(m.via, "brand");
    assert.match(m.line, /metformin 500 mg/);
  });

  it("STRENGTH MISMATCH refuses the dose even when the name matches", () => {
    const m = matchLabelToSchedule(
      { drug_name: "Metformin HCl", strength_text: "850 mg", expiry_date: "2027-01-01", image_quality: "good", bottle_visible: true },
      [med()],
      NOW,
    );
    assert.equal(m.matched, true);
    assert.equal(m.strengthOk, false);
    assert.match(m.line, /strength does not match/);
    assert.match(m.line, /not take this one/);
  });

  it("EXPIRED stock is named and refused", () => {
    const m = matchLabelToSchedule(
      { drug_name: "metformin", strength_text: "500 mg", expiry_date: "2025-01-01", image_quality: "good", bottle_visible: true },
      [med()],
      NOW,
    );
    assert.equal(m.expired, true);
    assert.match(m.line, /expired/);
    assert.match(m.line, /not take it/);
  });

  it("unknown medicine says so and warns — no guessing", () => {
    const m = matchLabelToSchedule(
      { drug_name: "Amlodipine", strength_text: "5 mg", expiry_date: "2027-01-01", image_quality: "good", bottle_visible: true },
      [med()],
      NOW,
    );
    assert.equal(m.matched, false);
    assert.match(m.line, /not any medicine in your schedule/);
    assert.match(m.line, /do not take it/);
  });

  it("strength-only hint when the name is unknown but the strength fits", () => {
    const m = matchLabelToSchedule(
      { drug_name: "Zolamid", strength_text: "500 mg", expiry_date: null, image_quality: "good", bottle_visible: true },
      [med()],
      NOW,
    );
    assert.match(m.line, /strength \(500 mg\) matches one of your medicines/);
    assert.match(m.line, /cannot be sure/);
  });

  it("unreadable label asks for a re-present, never a guess", () => {
    for (const parse of [
      { drug_name: "unknown", strength_text: "", expiry_date: null, image_quality: "good" as const, bottle_visible: false },
      { drug_name: "Metformin", strength_text: "500 mg", expiry_date: null, image_quality: "blurry" as const, bottle_visible: true },
      { drug_name: "Metformin", strength_text: "500 mg", expiry_date: null, image_quality: "dark" as const, bottle_visible: true },
    ]) {
      const m = matchLabelToSchedule(parse, [med()], NOW);
      assert.equal(m.matched, false);
      assert.match(m.line, /again|blurry|hold/i);
      assert.ok(!/metformin 500 mg tablet\./.test(m.line.replace(/^This is your /, "X")));
    }
  });

  it("wrong dose window is stated, not enforced silently", () => {
    const evening = new Date("2026-12-20T20:30:00+05:30");
    const m = matchLabelToSchedule(
      { drug_name: "metformin", strength_text: "500 mg", expiry_date: "2027-01-01", image_quality: "good", bottle_visible: true },
      [med({ times: ["morning"] })],
      evening,
    );
    assert.equal(m.due, "evening");
    assert.match(m.line, /scheduled for your morning dose, not the evening one/);
  });
});

describe("fcmAuth — HTTP v1 JWT", () => {
  it("builds a verifiable RS256 JWT with the messaging scope", async () => {
    resetFcmAuthForTests();
    const { generateKeyPairSync, createVerify } = await import("node:crypto");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const jwt = buildJwt("nyt@nyra.iam.gserviceaccount.com", pem);
    const [h, p, sig] = jwt.split(".");
    assert.equal(JSON.parse(Buffer.from(h!, "base64url").toString()).alg, "RS256");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as { scope: string; aud: string; iss: string };
    assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
    assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
    assert.equal(claims.iss, "nyt@nyra.iam.gserviceaccount.com");
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, "base64url"));
    assert.equal(ok, true);
  });
});
