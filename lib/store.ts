/**
 * lib/store.ts — in-memory session store.
 *
 * Single-process, single-instance store behind a globalThis singleton so Next.js
 * dev-mode HMR does not wipe it between route recompiles. On Vercel each warm
 * lambda has its own copy (documented in README "Limitations"); the device
 * contract + REST surface stay identical when this swaps to a durable store.
 */

import type { AlertCard, Contact, ConversationTurn, EventEntry, PairedApp, PairingChallenge, ScheduleItem, Severity } from "./types";
import { createSession, type VerificationSession } from "./verification";

export interface NyraStore {
  schedule: ScheduleItem[];
  contacts: Contact[];
  events: EventEntry[];
  alerts: AlertCard[];
  verification: VerificationSession;
  /** Session memory: names, preferences, facts. */
  memory: Record<string, string>;
  /** Keys like "metformin:500:morning:2026-12-19" recorded as taken. */
  doseTakenKeys: string[];
  /** Shared conversation memory across all mega-mind lanes (see lib/megamind.ts). */
  conversation: ConversationTurn[];
  /** Active pairing challenges (6-digit codes Nyra speaks; see lib/pairing.ts). */
  pairings: PairingChallenge[];
  /** Paired companion apps — the primary notification channel (push). */
  pairedApps: PairedApp[];
}

/** Demo contacts so the SOS fan-out works out of the box. Replace via POST /api/contacts. */
function seedContacts(): Contact[] {
  return [
    { id: "c1", name: "Maya", relation: "daughter", phone: null },
    { id: "c2", name: "Arjun", relation: "son", phone: null },
    { id: "c3", name: "Priya", relation: "granddaughter", phone: null },
  ];
}

export function freshStore(): NyraStore {
  return {
    schedule: [],
    contacts: seedContacts(),
    events: [],
    alerts: [],
    verification: createSession(new Date().toISOString()),
    memory: {},
    doseTakenKeys: [],
    conversation: [],
    pairings: [],
    pairedApps: [],
  };
}

const g = globalThis as unknown as { __nyraStore?: NyraStore };

export function getStore(): NyraStore {
  if (!g.__nyraStore) {
    g.__nyraStore = freshStore();
  }
  return g.__nyraStore;
}

let seq = 0;
export function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}`;
}

export function addEvent(
  store: NyraStore,
  source: EventEntry["source"],
  type: string,
  message: string,
  severity: Severity = "info",
  data?: Record<string, unknown>,
): EventEntry {
  const entry: EventEntry = {
    id: nextId("ev"),
    ts: new Date().toISOString(),
    source,
    type,
    message,
    severity,
    ...(data ? { data } : {}),
  };
  store.events.push(entry);
  if (store.events.length > 2000) store.events.splice(0, store.events.length - 2000);
  return entry;
}

export function clearSession(store: NyraStore): void {
  store.schedule = [];
  store.events = [];
  store.alerts = [];
  store.memory = {};
  store.doseTakenKeys = [];
  store.conversation = [];
  store.verification = createSession(new Date().toISOString());
}
