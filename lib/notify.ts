/**
 * lib/notify.ts — the family-notification pipeline. One helper used by
 * /api/notify, /api/verification and the SOS flow: persists an event, creates
 * an alert card, and delivers it — companion-app PUSH first (paired apps,
 * lib/pairing.ts), then the contact fan-out over the best configured channel
 * (Twilio / Telnyx / Telegram — lib/channels.ts), simulated otherwise.
 */

import { addEvent, nextId, type NyraStore } from "./store";
import { fanoutToContacts, providerBanner, sendPushToPairedApps } from "./channels";
import type { AlertCard, FanoutResult, NotificationType, Severity } from "./types";

export interface PushNotificationInput {
  type: NotificationType;
  title?: string;
  message: string;
  severity?: Severity;
  fanout?: boolean;
  voice?: boolean;
  fanoutContactId?: string | null;
  data?: Record<string, unknown>;
}

export async function pushNotification(store: NyraStore, input: PushNotificationInput): Promise<AlertCard> {
  const severity: Severity = input.severity ?? (input.type === "fall_alert" ? "critical" : "info");
  const title = input.title ?? input.type.replaceAll("_", " ");
  const ts = new Date().toISOString();

  // 1) Companion apps (primary): every notification lands in the caregiver app.
  if (store.pairedApps.length > 0) {
    const pushes = await sendPushToPairedApps(store.pairedApps, title, input.message, { type: input.type, severity, ...(input.data ?? {}) });
    for (const p of pushes) {
      addEvent(store, "push", `${input.type}_push`, `push to ${p.app}: ${p.detail}`, severity, { simulated: p.simulated, ok: p.ok });
    }
  }

  // 2) Contact fan-out (fallback for family without the app).
  let fanout: FanoutResult[] | undefined;
  if (input.fanout) {
    const targets = input.fanoutContactId
      ? store.contacts.filter((c) => c.id === input.fanoutContactId)
      : store.contacts;
    fanout = await fanoutToContacts(targets, `${title} — ${input.message}`, input.message, { voice: input.voice ?? false });
    for (const f of fanout) {
      addEvent(store, "twilio", `${input.type}_fanout`, `${f.channel} to ${f.contact}: ${f.detail}`, severity, {
        simulated: f.simulated,
        ok: f.ok,
      });
    }
    addEvent(store, "twilio", "fanout_provider", providerBanner());
  }

  const card: AlertCard = {
    id: nextId("alert"),
    ts,
    type: input.type,
    title,
    body: input.message,
    severity,
    simulated: fanout ? fanout.every((f) => f.simulated) : true,
    ...(fanout ? { fanout } : {}),
  };
  store.alerts.push(card);
  if (store.alerts.length > 200) store.alerts.splice(0, store.alerts.length - 200);

  addEvent(store, "api", input.type, `${title} — ${input.message}`, severity, input.data);
  return card;
}
