/**
 * lib/label-match.ts — WHICH medicine is this? Pure matcher between a parsed
 * label (/api/parse-label) and the user's schedule, with safety-first spoken
 * lines. "Any label, any colour, any language" is the vision side's job; this
 * module decides what Nyra may safely CLAIM about the bottle in her hand.
 *
 * Safety rules encoded here (never negotiable):
 *  - A strength mismatch means "may not be your usual" — never confirm a dose.
 *  - An unrecognised medicine is said to be unrecognised. No guessing.
 *  - Expired stock is named as expired, calmly.
 *  - Unreadable labels ask for a re-present, never a guess.
 */

import type { DoseTime, LabelParse, ScheduleItem } from "./types";

export interface LabelMatch {
  matched: boolean;
  item: ScheduleItem | null;
  /** How the name matched: schedule generic, a brand alias, or none. */
  via: "generic" | "brand" | null;
  /** false = the printed strength disagrees with the schedule entry. */
  strengthOk: boolean | null;
  /** true = label expiry is in the past. */
  expired: boolean | null;
  /** The dose window this bottle belongs to, when matched. */
  due: DoseTime | null;
  /** The calm sentence Nyra speaks. Always safe to say verbatim. */
  line: string;
}

/** "  Metformin  HCL " -> "metformin hcl"; drops strength units and punctuation. */
export function normalizeDrugName(text: string): string {
  return text
    .toLowerCase()
    .replace(/\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|units?)\b/gi, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** "500 mg" -> 500; "0.5 g" -> 500; "1g" -> 1000; unparseable -> null. */
export function parseStrengthMg(text: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(mg|mcg|g|ml)\b/i.exec(text);
  if (!m) return null;
  const n = parseFloat(m[1] ?? "");
  if (Number.isNaN(n)) return null;
  const unit = (m[2] ?? "").toLowerCase();
  if (unit === "mg") return Math.round(n);
  if (unit === "g") return Math.round(n * 1000);
  if (unit === "mcg") return Math.round(n / 1000);
  return null; // ml: liquid volume is not a strength the schedule stores
}

function containsName(needle: string, haystack: string): boolean {
  if (!needle) return false;
  return haystack.includes(needle) || needle.includes(haystack);
}

/** IST wall-clock hour, matching doseWindowOfHour's convention (lib/verification.ts). */
function istHour(now = new Date()): number {
  return Number(now.toLocaleString("en-IN", { hour: "numeric", hour12: false, timeZone: "Asia/Kolkata" }));
}

/**
 * Match a parsed label against the schedule. `now` is injectable for tests.
 * The spoken `line` is built from what was actually READ — nothing invented.
 */
export function matchLabelToSchedule(
  parse: Pick<LabelParse, "drug_name" | "strength_text" | "expiry_date" | "image_quality" | "bottle_visible">,
  schedule: ScheduleItem[],
  now = new Date(),
): LabelMatch {
  const base = { matched: false, item: null, via: null, strengthOk: null, expired: null, due: null } as const;

  // Nothing usable in frame -> ask for a re-present. Never guess.
  if (!parse.bottle_visible || !parse.drug_name || /^(unknown|null|n\/?a|none|unclear|unreadable)$/i.test(parse.drug_name.trim())) {
    return {
      ...base,
      line:
        "I could not read the label clearly. Hold the bottle so the writing faces the camera, keep it steady, and let me look again — better light helps too.",
    };
  }
  if (parse.image_quality === "blurry" || parse.image_quality === "dark") {
    return {
      ...base,
      line:
        "The label came out too blurry to read safely. Hold it a little closer to the camera, steady, in better light, and ask me once more.",
    };
  }

  const printed = normalizeDrugName(parse.drug_name);
  const printedMg = parseStrengthMg(parse.strength_text);
  const hour = istHour(now);
  const due: DoseTime = hour < 12 ? "morning" : "evening";

  // Name match: generic first (strongest), then brand aliases.
  let item: ScheduleItem | null = null;
  let via: "generic" | "brand" | null = null;
  for (const med of schedule) {
    if (containsName(normalizeDrugName(med.drugGeneric), printed)) {
      item = med;
      via = "generic";
      break;
    }
  }
  if (!item) {
    for (const med of schedule) {
      if (med.brandAliases.some((alias) => containsName(normalizeDrugName(alias), printed))) {
        item = med;
        via = "brand";
        break;
      }
    }
  }

  if (!item) {
    // Schedule-aware honesty: if the strength also matches something, say so
    // without ever naming a medicine that is not on the schedule.
    const strengthHint = printedMg !== null && schedule.some((m) => m.strengthMg === printedMg)
      ? ` The strength (${parse.strength_text}) matches one of your medicines, but the name does not, so I cannot be sure which one it is.`
      : "";
    return {
      ...base,
      line:
        `This reads as ${parse.drug_name}${parse.strength_text ? `, ${parse.strength_text}` : ""}, but it is not any medicine in your schedule.` +
        strengthHint +
        " Please do not take it without checking with family or the doctor first.",
    };
  }

  const strengthOk = printedMg === null ? null : printedMg === item.strengthMg;
  const expired = parse.expiry_date ? parse.expiry_date < now.toISOString().slice(0, 10) : null;

  const nameBit = `${item.drugGeneric}${item.strengthMg ? ` ${item.strengthMg} mg` : ""}`;
  let line: string;
  if (strengthOk === false) {
    line =
      `This looks like ${item.drugGeneric}, but the label reads ${parse.strength_text}, and your schedule says ${item.strengthMg} mg — the strength does not match. ` +
      "It may be a different dosage, so let us not take this one until someone checks it. Better safe.";
  } else if (expired === true) {
    line =
      `This is your ${nameBit} ${item.form}, but the label shows it expired on ${parse.expiry_date}. Please do not take it — we should get a fresh pack.`;
  } else {
    const timeBit = item.times.includes(due)
      ? `It is on your ${due} schedule.`
      : `It is scheduled for your ${item.times.join(" and ")} dose, not the ${due} one.`;
    line =
      `This is your ${nameBit} ${item.form}. ${timeBit}${expired === false ? " The pack is still within its expiry." : ""}`;
  }

  return { matched: true, item, via, strengthOk, expired, due, line };
}
