/**
 * lib/store.ts — session store with PERSISTENT MEMORY.
 *
 * Single-process store behind a globalThis singleton (HMR-safe). Memory,
 * conversation, schedule, dose records, contacts and pairings survive
 * process restarts via a JSON file (NYRA_DATA_DIR, default ./data; falls
 * back to the OS temp dir on read-only filesystems like serverless).
 * Nyra remembers between sessions now — the user's explicit requirement.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AlertCard, Contact, ConversationTurn, EventEntry, PairedApp, PairingChallenge, ScheduleItem, Severity } from "./types";
import type { HouseholdRecord, HouseholdSession } from "./household";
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
  /** THE household account for this deployment (null until registered; see lib/household.ts). */
  household: HouseholdRecord | null;
  /** Bearer sessions for the companion app (hashed tokens, 30-day TTL). */
  sessions: HouseholdSession[];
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
    household: null,
    sessions: [],
  };
}

// --- persistence ------------------------------------------------------------
// The persisted slice: everything that should survive a restart. The
// verification session is always fresh on boot (it is a short-lived state
// machine, not a memory).

/**
 * Where the state file lives: NYRA_DATA_DIR when set, else ./data — and when
 * that cannot be created (read-only serverless FS), the OS temp dir. On
 * Vercel this keeps the household, sessions, schedule and memory alive for
 * the life of a warm instance instead of evaporating on every boot.
 */
export function resolveDataDir(
  cwd = process.cwd(),
  env: { NYRA_DATA_DIR?: string } = process.env as { NYRA_DATA_DIR?: string },
): string {
  const configured = env.NYRA_DATA_DIR?.trim();
  if (configured) return configured;
  const cwdData = path.join(cwd, "data");
  try {
    mkdirSync(cwdData, { recursive: true });
    return cwdData;
  } catch {
    return path.join(tmpdir(), "nyra-data");
  }
}

const DATA_DIR = resolveDataDir();
const DATA_FILE = path.join(DATA_DIR, "nyra-state.json");

interface PersistedState {
  memory: Record<string, string>;
  conversation: ConversationTurn[];
  doseTakenKeys: string[];
  schedule: ScheduleItem[];
  contacts: Contact[];
  pairings: PairingChallenge[];
  pairedApps: PairedApp[];
  alerts: AlertCard[];
  events: EventEntry[];
  household: HouseholdRecord | null;
  sessions: HouseholdSession[];
}

export function serializeStore(store: NyraStore): PersistedState {
  return {
    memory: store.memory,
    conversation: store.conversation,
    doseTakenKeys: store.doseTakenKeys,
    schedule: store.schedule,
    contacts: store.contacts,
    pairings: store.pairings,
    pairedApps: store.pairedApps,
    alerts: store.alerts,
    events: store.events.slice(-400),
    household: store.household,
    sessions: store.sessions,
  };
}

export function hydrateStore(raw: Partial<PersistedState>, base: NyraStore): NyraStore {
  if (raw.memory && typeof raw.memory === "object") base.memory = raw.memory;
  if (Array.isArray(raw.conversation)) base.conversation = raw.conversation.slice(-200);
  if (Array.isArray(raw.doseTakenKeys)) base.doseTakenKeys = raw.doseTakenKeys;
  if (Array.isArray(raw.schedule)) base.schedule = raw.schedule;
  if (Array.isArray(raw.contacts) && raw.contacts.length) base.contacts = raw.contacts;
  if (Array.isArray(raw.pairings)) base.pairings = raw.pairings;
  if (Array.isArray(raw.pairedApps)) base.pairedApps = raw.pairedApps;
  if (Array.isArray(raw.alerts)) base.alerts = raw.alerts.slice(-100);
  if (Array.isArray(raw.events)) base.events = raw.events.slice(-400);
  if (raw.household && typeof raw.household === "object" && "codeHash" in raw.household) base.household = raw.household;
  if (Array.isArray(raw.sessions)) base.sessions = raw.sessions;
  return base;
}

let dirty = false;
let flushTimer: ReturnType<typeof setInterval> | null = null;

/** Mark the store as changed; the debounced flusher writes it within seconds. */
export function markDirty(): void {
  dirty = true;
}

export function dataFilePath(): string {
  return DATA_FILE;
}

/** Write the persisted slice to disk immediately (best effort, never throws). */
export function flushStore(store: NyraStore): boolean {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(DATA_FILE, JSON.stringify(serializeStore(store)), "utf8");
    dirty = false;
    return true;
  } catch {
    // Read-only FS (serverless) — memory stays process-local, degrading
    // gracefully to the old behavior.
    dirty = false;
    return false;
  }
}

function loadStore(base: NyraStore): NyraStore {
  try {
    if (!existsSync(DATA_FILE)) return base;
    const raw = JSON.parse(readFileSync(DATA_FILE, "utf8")) as Partial<PersistedState>;
    return hydrateStore(raw, base);
  } catch {
    return base; // corrupt file: start fresh rather than crash the companion
  }
}

const g = globalThis as unknown as { __nyraStore?: NyraStore; __nyraFlushTimer?: boolean };

export function getStore(): NyraStore {
  if (!g.__nyraStore) {
    g.__nyraStore = loadStore(freshStore());
    if (!g.__nyraFlushTimer) {
      g.__nyraFlushTimer = true;
      flushTimer = setInterval(() => {
        if (dirty && g.__nyraStore) flushStore(g.__nyraStore);
      }, 3000);
      flushTimer.unref?.();
    }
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
  markDirty();
  return entry;
}

export function clearSession(store: NyraStore): void {
  markDirty();
  store.schedule = [];
  store.events = [];
  store.alerts = [];
  store.memory = {};
  store.doseTakenKeys = [];
  store.conversation = [];
  store.verification = createSession(new Date().toISOString());
}
