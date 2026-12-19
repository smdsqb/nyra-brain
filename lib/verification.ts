/**
 * lib/verification.ts — THE HEADLINE.
 *
 * Pure, side-effect-free medication-verification state machine.
 * The same module runs (a) in the browser test harness via /api/verification,
 * (b) in unit tests, and (c) later on the glasses backend — unchanged.
 *
 * States (per spec):
 *   IDLE -> ASK_FOR_BOTTLE -> WAIT_FOR_BOTTLE -> CAPTURE_LABEL -> PARSE_LABEL
 *        -> MATCH -> CONFIRM  (speak confirmation + haptic + log)
 *        |  WARN_AND_STOP     (wrong drug / strength / expired / duplicate: refuse loudly,
 *                              notify family, log incident)
 *        |  NEED_BETTER_PHOTO (re-ask once)
 *
 * Everything is expressed as `transition(session, event, ctx) -> {session, effects, match?}`.
 * Effects are data, not actions — the caller decides how to speak / capture / notify.
 */

import type { DoseTime, LabelParse, NotificationType, ScheduleItem, Severity } from "./types";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type VerificationStateName =
  | "IDLE"
  | "ASK_FOR_BOTTLE"
  | "WAIT_FOR_BOTTLE"
  | "CAPTURE_LABEL"
  | "PARSE_LABEL"
  | "NEED_BETTER_PHOTO"
  | "CONFIRM"
  | "WARN_AND_STOP"
  | "CLOSED";

/** How many times we may ask for a better photo. Spec: re-ask once. */
export const RETRY_BUDGET = 1;
/** How many frames are captured per label burst. Spec: burst of 3. */
export const BURST_FRAMES = 3;

export interface VerificationSession {
  state: VerificationStateName;
  retriesLeft: number;
  startedAt: string;
  /** Dose window pinned at START (so a simulated evening check stays evening). */
  doseWindow: DoseTime;
  /** Schedule item we last matched against (filled on LABEL_PARSED evaluation). */
  lastMatchedItem: ScheduleItem | null;
  lastDecision: MatchDecision | null;
  lastError: string | null;
}

export type MatchDecision =
  | "MATCH"
  | "WRONG_DRUG"
  | "WRONG_STRENGTH"
  | "EXPIRED"
  | "DUPLICATE_DOSE"
  | "WRONG_TIME"
  | "UNPARSEABLE"
  | "NO_ITEM_VISIBLE";

export interface MatchResult {
  decision: MatchDecision;
  /** The item whose generic/brand name matched the label, if any. */
  matchedItem: ScheduleItem | null;
  /** Human-readable reasons supporting the decision. */
  reasons: string[];
  /** Parsed numeric strength from the label (mg), when parseable. */
  parsedStrengthMg: number | null;
}

export interface VerificationContext {
  schedule: ScheduleItem[];
  /** Full ISO timestamp of "now". */
  nowISO: string;
  /** Which dose window we are verifying for. */
  doseWindow: DoseTime;
  /** Keys like "metformin:500:morning:2026-12-19" already recorded as taken today. */
  doseTakenKeys: string[];
}

export type VerificationEvent =
  | { type: "START" }
  | { type: "BOTTLE_SHOWN" }
  | { type: "FRAMES_CAPTURED" }
  | { type: "LABEL_PARSED"; label: LabelParse }
  | { type: "PARSE_FAILED"; reason: string }
  | { type: "USER_CONFIRMED"; confirmed: boolean }
  | { type: "CANCEL" };

export type VerificationEffect =
  | { kind: "speak"; text: string }
  | { kind: "capture_frames"; count: number }
  | { kind: "notify"; notificationType: NotificationType; message: string; severity: Severity }
  | { kind: "haptic" }
  | { kind: "log"; message: string }
  | { kind: "record_dose_taken"; key: string };

export interface TransitionResult {
  session: VerificationSession;
  effects: VerificationEffect[];
  match: MatchResult | null;
}

// ---------------------------------------------------------------------------
// Helpers (pure)
// ---------------------------------------------------------------------------

/** Normalize a drug name for fuzzy compare: lowercase, strip punctuation/spaces. */
export function normalizeDrugName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Parse "500 mg", "500mg", "0.5 g", "1g" -> mg, or null when unreadable. */
export function parseStrengthMg(strengthText: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*(mg|mcg|g|iu)\b/i.exec(strengthText);
  if (!m || m[1] === undefined || m[2] === undefined) return null;
  const value = Number.parseFloat(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2].toLowerCase();
  if (unit === "mg") return Math.round(value);
  if (unit === "g") return Math.round(value * 1000);
  if (unit === "mcg") return Math.round(value / 1000);
  // IU has no mg equivalent — treat as unparseable for numeric compare.
  return null;
}

/** Local YYYY-MM-DD of an ISO timestamp. */
export function dateKeyOf(iso: string): string {
  return iso.slice(0, 10);
}

/** Dose window from wall-clock hour: before 12:00 -> morning, else evening. */
export function doseWindowOfHour(hour: number): DoseTime {
  return hour < 12 ? "morning" : "evening";
}

export function doseKeyOf(generic: string, strengthMg: number, window: DoseTime, today: string): string {
  return `${generic}:${strengthMg}:${window}:${today}`;
}

/** True when the label name matches the item's generic or any brand alias. */
function nameMatches(labelName: string, item: ScheduleItem): boolean {
  const label = normalizeDrugName(labelName);
  if (!label) return false;
  const candidates = [item.drugGeneric, ...item.brandAliases].map(normalizeDrugName);
  return candidates.some((c) => c.length > 0 && (label === c || label.includes(c) || c.includes(label)));
}

/** Pure fuzzy match of a parsed label against the schedule + today's dose state. */
export function matchLabel(label: LabelParse, ctx: VerificationContext): MatchResult {
  const today = dateKeyOf(ctx.nowISO);

  if (!label.bottle_visible) {
    return { decision: "NO_ITEM_VISIBLE", matchedItem: null, reasons: ["No medicine bottle is visible in the frame."], parsedStrengthMg: null };
  }

  const nameCandidate = ctx.schedule.find((item) => nameMatches(label.drug_name, item));
  if (!nameCandidate) {
    return {
      decision: "WRONG_DRUG",
      matchedItem: null,
      reasons: [
        `Label reads "${label.drug_name}", which does not match any scheduled medicine (${ctx.schedule.map((s) => `${s.drugGeneric} ${s.strengthMg}mg`).join(", ") || "none"}).`,
      ],
      parsedStrengthMg: null,
    };
  }

  const parsedStrengthMg = parseStrengthMg(label.strength_text);
  if (parsedStrengthMg === null) {
    return {
      decision: "UNPARSEABLE",
      matchedItem: nameCandidate,
      reasons: [`Could not read a numeric strength from "${label.strength_text}".`],
      parsedStrengthMg: null,
    };
  }

  if (parsedStrengthMg !== nameCandidate.strengthMg) {
    return {
      decision: "WRONG_STRENGTH",
      matchedItem: nameCandidate,
      reasons: [`Label says ${parsedStrengthMg} mg but the schedule says ${nameCandidate.strengthMg} mg for ${nameCandidate.drugGeneric}.`],
      parsedStrengthMg,
    };
  }

  if (label.expiry_date) {
    const expiryDay = label.expiry_date.slice(0, 10);
    if (expiryDay < today) {
      return {
        decision: "EXPIRED",
        matchedItem: nameCandidate,
        reasons: [`Label expiry ${expiryDay} is before today (${today}).`],
        parsedStrengthMg,
      };
    }
  }

  const key = doseKeyOf(nameCandidate.drugGeneric, nameCandidate.strengthMg, ctx.doseWindow, today);
  if (ctx.doseTakenKeys.includes(key)) {
    return {
      decision: "DUPLICATE_DOSE",
      matchedItem: nameCandidate,
      reasons: [`${nameCandidate.drugGeneric} ${ctx.doseWindow} dose was already recorded as taken today.`],
      parsedStrengthMg,
    };
  }

  if (!nameCandidate.times.includes(ctx.doseWindow)) {
    return {
      decision: "WRONG_TIME",
      matchedItem: nameCandidate,
      reasons: [
        `${nameCandidate.drugGeneric} ${nameCandidate.strengthMg} mg is scheduled for ${nameCandidate.times.join(" and ")}, but this is the ${ctx.doseWindow} dose.`,
      ],
      parsedStrengthMg,
    };
  }

  return {
    decision: "MATCH",
    matchedItem: nameCandidate,
    reasons: [
      `${label.drug_name} matched ${nameCandidate.drugGeneric} (${nameCandidate.brandAliases.join(", ") || "no brand aliases"}) ${nameCandidate.strengthMg} mg.`,
      label.expiry_date ? `Expiry ${label.expiry_date.slice(0, 10)} is valid.` : "Expiry not readable on label — accepted without expiry check.",
    ],
    parsedStrengthMg,
  };
}

export function createSession(nowISO: string, doseWindow: DoseTime = "morning"): VerificationSession {
  return {
    state: "IDLE",
    retriesLeft: RETRY_BUDGET,
    startedAt: nowISO,
    doseWindow,
    lastMatchedItem: null,
    lastDecision: null,
    lastError: null,
  };
}

// ---------------------------------------------------------------------------
// The transition function
// ---------------------------------------------------------------------------

const noMatch: MatchResult | null = null;

export function transition(session: VerificationSession, event: VerificationEvent, ctx: VerificationContext): TransitionResult {
  const effects: VerificationEffect[] = [];
  const next: VerificationSession = { ...session, lastError: null };

  switch (event.type) {
    // ---------------------------------------------------------------- START
    case "START": {
      if (ctx.schedule.length === 0) {
        next.state = "CLOSED";
        next.lastDecision = null;
        effects.push({
          kind: "speak",
          text: "I checked your medicine list just now — there is nothing scheduled in it yet. Once your family adds a medicine, I will check each dose with you, exactly like this.",
        });
        effects.push({ kind: "log", message: "verification: schedule empty — nothing to verify" });
        return { session: next, effects, match: noMatch };
      }
      next.state = "ASK_FOR_BOTTLE";
      next.retriesLeft = RETRY_BUDGET;
      next.doseWindow = ctx.doseWindow;
      next.lastMatchedItem = null;
      next.lastDecision = null;
      const names = ctx.schedule
        .filter((s) => s.times.includes(ctx.doseWindow))
        .map((s) => `${s.drugGeneric} ${s.strengthMg} mg`);
      const doseName = names.length > 0 ? names.join(" and ") : ctx.schedule.map((s) => `${s.drugGeneric} ${s.strengthMg} mg`).join(" and ");
      effects.push({
        kind: "speak",
        text: `It is time for your ${ctx.doseWindow} medicine — ${doseName}. Before you take it, please show me the bottle. Hold the label towards the camera, steady, so I can read it.`,
      });
      effects.push({
        kind: "notify",
        notificationType: "dose_check_started",
        message: `Dose-time check started for ${doseName} (${ctx.doseWindow}).`,
        severity: "info",
      });
      effects.push({ kind: "log", message: `verification: START (${ctx.doseWindow}) -> ASK_FOR_BOTTLE` });
      return { session: next, effects, match: noMatch };
    }

    // --------------------------------------------------------- BOTTLE_SHOWN
    case "BOTTLE_SHOWN": {
      if (next.state === "ASK_FOR_BOTTLE" || next.state === "WAIT_FOR_BOTTLE" || next.state === "NEED_BETTER_PHOTO") {
        next.state = "CAPTURE_LABEL";
        effects.push({ kind: "capture_frames", count: BURST_FRAMES });
        effects.push({ kind: "log", message: `verification: capturing burst of ${BURST_FRAMES} frames` });
      } else {
        next.lastError = `BOTTLE_SHOWN ignored in state ${next.state}`;
        effects.push({ kind: "log", message: `verification: ${next.lastError}` });
      }
      return { session: next, effects, match: noMatch };
    }

    // ------------------------------------------------------ FRAMES_CAPTURED
    case "FRAMES_CAPTURED": {
      if (next.state === "CAPTURE_LABEL") {
        next.state = "PARSE_LABEL";
        effects.push({ kind: "log", message: "verification: frames captured -> parsing label" });
      } else {
        next.lastError = `FRAMES_CAPTURED ignored in state ${next.state}`;
        effects.push({ kind: "log", message: `verification: ${next.lastError}` });
      }
      return { session: next, effects, match: noMatch };
    }

    // ---------------------------------------------------------- PARSE_FAILED
    case "PARSE_FAILED": {
      const reason = event.reason || "Could not read the label.";
      if (next.state !== "PARSE_LABEL" && next.state !== "NEED_BETTER_PHOTO" && next.state !== "CAPTURE_LABEL") {
        next.lastError = `PARSE_FAILED ignored in state ${next.state}`;
        effects.push({ kind: "log", message: `verification: ${next.lastError}` });
        return { session: next, effects, match: noMatch };
      }
      if (next.retriesLeft > 0) {
        next.retriesLeft -= 1;
        next.state = "NEED_BETTER_PHOTO";
        effects.push({
          kind: "speak",
          text: "I could not read that clearly. Please hold the bottle a little steady, and move to better light if you can. Show me the label again — one more try.",
        });
        effects.push({ kind: "log", message: `verification: parse failed (${reason}) -> NEED_BETTER_PHOTO (${next.retriesLeft} retries left)` });
      } else {
        next.state = "CLOSED";
        next.lastDecision = "UNPARSEABLE";
        next.lastError = reason;
        effects.push({
          kind: "speak",
          text: "I am still not able to read the label, and I will not guess with medicines. Please take this dose only if you are sure it is the right bottle. I am telling your family that we could not verify it.",
        });
        effects.push({
          kind: "notify",
          notificationType: "verification_aborted",
          message: `Label verification could not complete: ${reason}`,
          severity: "warning",
        });
        effects.push({ kind: "log", message: `verification: parse failed again -> CLOSED (aborted)` });
      }
      return { session: next, effects, match: noMatch };
    }

    // ---------------------------------------------------------- LABEL_PARSED
    case "LABEL_PARSED": {
      if (next.state !== "PARSE_LABEL" && next.state !== "NEED_BETTER_PHOTO" && next.state !== "CAPTURE_LABEL") {
        next.lastError = `LABEL_PARSED ignored in state ${next.state}`;
        effects.push({ kind: "log", message: `verification: ${next.lastError}` });
        return { session: next, effects, match: noMatch };
      }

      // Image quality gate — blurry/dark frames get one gentle retry.
      if (event.label.image_quality !== "good" && next.retriesLeft > 0) {
        next.retriesLeft -= 1;
        next.state = "NEED_BETTER_PHOTO";
        effects.push({
          kind: "speak",
          text: "That photo came out a little blurry and I will not guess with medicines. Please hold the bottle steady and try once more for me.",
        });
        effects.push({ kind: "log", message: `verification: image ${event.label.image_quality} -> NEED_BETTER_PHOTO (${next.retriesLeft} left)` });
        return { session: next, effects, match: noMatch };
      }

      // Two bottles in frame — ask for one, without consuming the photo retry.
      if (event.label.multiple_bottles) {
        next.state = "WAIT_FOR_BOTTLE";
        effects.push({
          kind: "speak",
          text: "I can see more than one bottle there. Please show me just the one you are about to take — hold it alone in front of the camera.",
        });
        effects.push({ kind: "log", message: "verification: multiple bottles in frame -> WAIT_FOR_BOTTLE (single bottle request)" });
        return { session: next, effects, match: noMatch };
      }

      const match = matchLabel(event.label, ctx);
      next.lastDecision = match.decision;
      next.lastMatchedItem = match.matchedItem;
      return finishMatch(next, match, ctx, effects);
    }

    // -------------------------------------------------------- USER_CONFIRMED
    case "USER_CONFIRMED": {
      if (next.state !== "CONFIRM") {
        next.lastError = `USER_CONFIRMED ignored in state ${next.state}`;
        effects.push({ kind: "log", message: `verification: ${next.lastError}` });
        return { session: next, effects, match: noMatch };
      }
      const item = next.lastMatchedItem;
      next.state = "CLOSED";
      if (event.confirmed && item) {
        const key = doseKeyOf(item.drugGeneric, item.strengthMg, ctx.doseWindow, dateKeyOf(ctx.nowISO));
        effects.push({ kind: "record_dose_taken", key });
        effects.push({ kind: "speak", text: "Good. I have noted your dose, and told your family. That is all done — shall we get on with the day?" });
        effects.push({ kind: "haptic" });
        effects.push({
          kind: "notify",
          notificationType: "dose_taken",
          message: `${item.drugGeneric} ${item.strengthMg} mg (${ctx.doseWindow}) confirmed by photo verification.`,
          severity: "info",
        });
        effects.push({ kind: "log", message: "verification: WRONG_TIME confirmed by user -> dose recorded" });
      } else {
        effects.push({ kind: "speak", text: "Understood — I will not count this dose. Keep the bottle back, and I will remind you again at the right time." });
        effects.push({
          kind: "notify",
          notificationType: "dose_skipped",
          message: `${item ? `${item.drugGeneric} ${item.strengthMg} mg` : "Dose"} (${ctx.doseWindow}) not taken after time-window warning.`,
          severity: "info",
        });
        effects.push({ kind: "log", message: "verification: WRONG_TIME declined -> dose skipped" });
      }
      return { session: next, effects, match: noMatch };
    }

    // ---------------------------------------------------------------- CANCEL
    case "CANCEL": {
      next.state = "CLOSED";
      effects.push({ kind: "speak", text: "Okay, I will leave the medicines for now. We can check the next dose together." });
      effects.push({ kind: "log", message: "verification: cancelled -> CLOSED" });
      return { session: next, effects, match: noMatch };
    }
  }
}

/** Apply a match decision to the session (WARN_AND_STOP / CONFIRM / success). */
function finishMatch(
  session: VerificationSession,
  match: MatchResult,
  ctx: VerificationContext,
  effects: VerificationEffect[],
): TransitionResult {
  const next: VerificationSession = { ...session };
  // Decisions MATCH and WRONG_TIME always carry the matched item (see matchLabel).
  const item = match.matchedItem as ScheduleItem;

  switch (match.decision) {
    case "MATCH": {
      next.state = "CLOSED";
      const key = doseKeyOf(item.drugGeneric, item.strengthMg, ctx.doseWindow, dateKeyOf(ctx.nowISO));
      effects.push({ kind: "record_dose_taken", key });
      effects.push({
        kind: "speak",
        text: `That is right — ${item.drugGeneric} ${item.strengthMg} mg for your ${ctx.doseWindow} dose. All good, please go ahead and take it. I have noted it and told your family.`,
      });
      effects.push({ kind: "haptic" });
      effects.push({
        kind: "notify",
        notificationType: "dose_taken",
        message: `${item.drugGeneric} ${item.strengthMg} mg (${ctx.doseWindow}) verified: name, strength and expiry matched.`,
        severity: "info",
      });
      effects.push({ kind: "log", message: `verification: MATCH ${item.drugGeneric} ${item.strengthMg}mg -> CONFIRM (dose recorded)` });
      return { session: next, effects, match };
    }

    case "WRONG_TIME": {
      // Right bottle, wrong window — warn, and proceed only on explicit confirmation.
      next.state = "CONFIRM";
      effects.push({
        kind: "speak",
        text: `Hold on — ${item.drugGeneric} ${item.strengthMg} mg is your ${item.times.join(" and ")} medicine, and it is ${ctx.doseWindow} now. Are you sure you should take it? Say yes or no.`,
      });
      effects.push({
        kind: "notify",
        notificationType: "medication_warning",
        message: `${item.drugGeneric} ${item.strengthMg} mg taken outside its ${item.times.join("/")} window (${ctx.doseWindow}) — user asked to confirm.`,
        severity: "warning",
      });
      effects.push({ kind: "log", message: `verification: WRONG_TIME -> CONFIRM (explicit user confirmation required)` });
      return { session: next, effects, match };
    }

    case "NO_ITEM_VISIBLE": {
      // Treated like an unreadable label: one polite retry.
      if (next.retriesLeft > 0) {
        next.retriesLeft -= 1;
        next.state = "NEED_BETTER_PHOTO";
        effects.push({ kind: "speak", text: "I do not see the bottle yet. Please hold it up to the camera, label towards me, and I will look once more." });
        effects.push({ kind: "log", message: "verification: no bottle visible -> NEED_BETTER_PHOTO" });
        return { session: next, effects, match };
      }
      next.state = "CLOSED";
      next.lastDecision = "NO_ITEM_VISIBLE";
      effects.push({
        kind: "speak",
        text: "I still cannot see the bottle, and I will not count a dose I could not verify. Please take it only if you are sure. I am telling your family the check did not complete.",
      });
      effects.push({
        kind: "notify",
        notificationType: "verification_aborted",
        message: "Verification aborted: no bottle shown after retry.",
        severity: "warning",
      });
      effects.push({ kind: "log", message: "verification: no bottle shown twice -> CLOSED (aborted)" });
      return { session: next, effects, match };
    }

    case "UNPARSEABLE": {
      if (next.retriesLeft > 0) {
        next.retriesLeft -= 1;
        next.state = "NEED_BETTER_PHOTO";
        effects.push({
          kind: "speak",
          text: "I can see the bottle but not the strength written on it. Please bring it a little closer to the camera and hold it steady — one more try.",
        });
        effects.push({ kind: "log", message: "verification: strength unreadable -> NEED_BETTER_PHOTO" });
        return { session: next, effects, match };
      }
      next.state = "WARN_AND_STOP";
      next.lastDecision = "UNPARSEABLE";
      effects.push({
        kind: "speak",
        text: "I could not read the strength on the label, and I will not guess with medicines. Please do not take this dose now. I am telling your family so someone can help.",
      });
      effects.push({
        kind: "notify",
        notificationType: "medication_warning",
        message: "Verification stopped: label strength unreadable. Dose NOT confirmed.",
        severity: "warning",
      });
      effects.push({ kind: "log", message: "verification: strength unreadable after retry -> WARN_AND_STOP" });
      return { session: next, effects, match };
    }

    // WRONG_DRUG | WRONG_STRENGTH | EXPIRED | DUPLICATE_DOSE -> refuse loudly, stop.
    case "WRONG_DRUG":
    case "WRONG_STRENGTH":
    case "EXPIRED":
    case "DUPLICATE_DOSE": {
      next.state = "WARN_AND_STOP";
      const reasons = match.reasons.join(" ");
      const refusals: Record<typeof match.decision, string> = {
        WRONG_DRUG: "Stop, please — that is not your medicine. Put that bottle back. I am telling your family right now.",
        WRONG_STRENGTH: "Stop, please — that is the right medicine but the wrong strength. Do not take it. I am telling your family right now.",
        EXPIRED: "Stop, please — that bottle has expired. Do not take it. I am telling your family right now.",
        DUPLICATE_DOSE: "Stop, please — you have already taken this dose today. Taking it again is not safe. I am telling your family right now.",
      };
      effects.push({ kind: "speak", text: refusals[match.decision] });
      effects.push({
        kind: "notify",
        notificationType: "medication_warning",
        message: `Dose REFUSED (${match.decision}): ${reasons}`,
        severity: "critical",
      });
      effects.push({ kind: "log", message: `verification: ${match.decision} -> WARN_AND_STOP (${reasons})` });
      return { session: next, effects, match };
    }
  }
}
