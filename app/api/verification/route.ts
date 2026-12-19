/**
 * /api/verification — DEVICE CONTRACT endpoint (state queries + events).
 * Drives the pure state machine in lib/verification.ts server-side and returns
 * the effects the caller (harness UI or glasses) must execute: speak/capture/
 * haptic. notify + record_dose_taken + log effects are applied here.
 */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { pushNotification } from "@/lib/notify";
import { dateKeyOf, doseKeyOf, doseWindowOfHour, transition, type VerificationEffect, type VerificationEvent } from "@/lib/verification";
import type { DoseTime, LabelParse } from "@/lib/types";

interface VerificationBody {
  action?: unknown;
  label?: unknown;
  reason?: unknown;
  confirmed?: unknown;
  doseWindow?: unknown;
}

async function applyServerEffects(store: ReturnType<typeof getStore>, effects: VerificationEffect[]): Promise<void> {
  for (const effect of effects) {
    if (effect.kind === "notify") {
      await pushNotification(store, {
        type: effect.notificationType,
        title: effect.notificationType.replaceAll("_", " "),
        message: effect.message,
        severity: effect.severity,
        // Family gets pinged for medication warnings and critical alerts.
        fanout: effect.severity === "critical" || effect.severity === "warning",
      });
    } else if (effect.kind === "record_dose_taken" && effect.key) {
      if (!store.doseTakenKeys.includes(effect.key)) store.doseTakenKeys.push(effect.key);
    } else if (effect.kind === "log" && effect.message) {
      addEvent(store, "verification", "machine_log", effect.message);
    }
  }
}

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  return NextResponse.json({
    session: store.verification,
    doseTakenKeys: store.doseTakenKeys,
    scheduleSize: store.schedule.length,
  });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: VerificationBody;
  try {
    body = (await req.json()) as VerificationBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const action = body.action;

  if (action === "reset") {
    store.verification = { ...store.verification, state: "IDLE", retriesLeft: 1, lastDecision: null, lastError: null, lastMatchedItem: null };
    addEvent(store, "verification", "reset", "Verification state reset to IDLE");
    return NextResponse.json({ session: store.verification, effects: [] });
  }

  const nowISO = new Date().toISOString();
  const clockHour = Number(nowISO.slice(11, 13));
  // Precedence: explicit body override > window pinned at START > wall clock.
  const bodyWindow: DoseTime | null = body.doseWindow === "morning" || body.doseWindow === "evening" ? body.doseWindow : null;
  const doseWindow: DoseTime = bodyWindow ?? store.verification.doseWindow ?? doseWindowOfHour(Number.isFinite(clockHour) ? clockHour : 0);

  let event: VerificationEvent;
  switch (action) {
    case "start":
      event = { type: "START" };
      break;
    case "bottle_shown":
      event = { type: "BOTTLE_SHOWN" };
      break;
    case "frames_captured":
      event = { type: "FRAMES_CAPTURED" };
      break;
    case "label_parsed": {
      const label = body.label as Partial<LabelParse> | undefined;
      if (!label || typeof label !== "object") {
        return NextResponse.json({ error: "label_parsed requires label: LabelParse" }, { status: 400 });
      }
      event = {
        type: "LABEL_PARSED",
        label: {
          drug_name: typeof label.drug_name === "string" ? label.drug_name : "",
          strength_text: typeof label.strength_text === "string" ? label.strength_text : "",
          expiry_date: typeof label.expiry_date === "string" ? label.expiry_date : null,
          multiple_bottles: label.multiple_bottles === true,
          bottle_visible: label.bottle_visible !== false,
          image_quality: label.image_quality === "blurry" || label.image_quality === "dark" ? label.image_quality : "good",
        },
      };
      break;
    }
    case "parse_failed":
      event = { type: "PARSE_FAILED", reason: typeof body.reason === "string" ? body.reason : "unknown" };
      break;
    case "user_confirmed":
      event = { type: "USER_CONFIRMED", confirmed: body.confirmed === true };
      break;
    case "cancel":
      event = { type: "CANCEL" };
      break;
    default:
      return NextResponse.json(
        { error: "action must be: start | bottle_shown | frames_captured | label_parsed | parse_failed | user_confirmed | cancel | reset" },
        { status: 400 },
      );
  }

  addEvent(store, "verification", `event:${event.type}`, `Verification event ${event.type}${event.type === "PARSE_FAILED" ? ` (${(event as { reason?: string }).reason ?? ""})` : ""}`, "info");

  const result = transition(store.verification, event, {
    schedule: store.schedule,
    nowISO,
    doseWindow,
    doseTakenKeys: store.doseTakenKeys,
  });
  store.verification = result.session;
  applyServerEffects(store, result.effects);

  if (event.type === "LABEL_PARSED" && result.match) {
    addEvent(
      store,
      "verification",
      `match:${result.match.decision}`,
      `${result.match.decision} — ${result.match.reasons.join(" ")}`,
      result.match.decision === "MATCH" || result.match.decision === "WRONG_TIME" ? "info" : "critical",
      { reasons: result.match.reasons, parsedStrengthMg: result.match.parsedStrengthMg },
    );
  }

  return NextResponse.json({ session: result.session, effects: result.effects, match: result.match, doseKey: result.session.lastMatchedItem ? doseKeyOf(result.session.lastMatchedItem.drugGeneric, result.session.lastMatchedItem.strengthMg, doseWindow, dateKeyOf(nowISO)) : null });
}
