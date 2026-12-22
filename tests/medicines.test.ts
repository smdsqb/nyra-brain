/**
 * tests/medicines.test.ts — the government-database medicine registry
 * (lib/medicines.ts). The bundle lookup needs the built registry file
 * (data/medicines.registry.json.gz — built by scripts/build_medicine_registry.py);
 * the strength verifier and normalization are pure and tested standalone.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lookupMedicineBundle, verifyStrength, type RegistryHit } from "../lib/medicines";
import { existsSync } from "node:fs";

const REGISTRY_PRESENT = existsSync("public/medicines.registry.json.gz");

function hit(overrides: Partial<RegistryHit> = {}): RegistryHit {
  return {
    displayName: "amlodipine 5 MG Oral Tablet",
    kind: "generic",
    strengths: ["5MG", "10MG"],
    ingredients: ["amlodipine"],
    source: "test",
    strengthOk: null,
    ...overrides,
  };
}

describe("medicines registry", () => {
  it("verifies printed strength against the official list (+10% tolerance)", () => {
    assert.equal(verifyStrength(hit(), 5), true);
    assert.equal(verifyStrength(hit(), 10), true);
    assert.equal(verifyStrength(hit(), 20), false);
    assert.equal(verifyStrength(hit(), 5.4), true); // rounding/soft gel tolerance
    // 1 mg printed vs 5 mg listed: mismatch
    assert.equal(verifyStrength(hit(), 1), false);
  });

  it("returns null when the registry lists no parseable strengths — unknown, not failure", () => {
    assert.equal(verifyStrength(hit({ strengths: [] }), 5), null);
    assert.equal(verifyStrength(hit(), null), null);
    // "0.5%" has no mg sense — unparseable -> null
    assert.equal(verifyStrength(hit({ strengths: ["0.5%"] }), 5), null);
  });

  it("bundle lookup finds canonical drugs and brands in the government registry", { skip: !REGISTRY_PRESENT }, async () => {
    // The prescribable bundle is US-named: acetaminophen (paracetamol's US
    // name resolves via the LIVE RxNav chain at runtime, not the bundle).
    for (const [name, expect] of [
      ["acetaminophen", /acetaminophen/i],
      ["Tylenol", /tylenol|acetaminophen/i],
      ["Norvasc", /norvasc|amlodipine/i],
      ["metformin", /metformin/i],
      ["amlodipine 5 mg", /amlodipine/i],
    ] as const) {
      const hits = await lookupMedicineBundle(name);
      assert.ok(hits.length > 0, `expected a registry hit for ${name}`);
      assert.match(hits[0]!.displayName, expect as RegExp);
    }
  });

  it("strength-aware ranking puts the printed strength first", { skip: !REGISTRY_PRESENT }, async () => {
    const hits = await lookupMedicineBundle("amlodipine", 3, 5);
    assert.ok(hits[0]!.strengths.some((st) => /5/.test(st)), `top hit should be the 5 mg product, got ${hits[0]!.displayName}`);
  });

  it("bundle lookup returns nothing for nonsense and empty input", { skip: !REGISTRY_PRESENT }, async () => {
    assert.deepEqual(await lookupMedicineBundle(""), []);
    assert.ok((await lookupMedicineBundle("zzqxvv totally not a drug 7732")).length <= 1);
  });
});
