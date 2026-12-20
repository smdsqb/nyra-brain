/**
 * Shared types for the whole Nyra brain. Strict; no `any` anywhere.
 * These types are the contract between the test harness UI, the API routes,
 * the verification state machine, and (later) the ESP32 glasses.
 */

// ---------- Schedule / medication ----------

export type DoseTime = "morning" | "evening";

export interface ScheduleItem {
  id: string;
  /** Generic (chemical) name, lowercase-normalized at input, e.g. "metformin". */
  drugGeneric: string;
  /** Brand aliases, e.g. ["Glycomet", "Glucophage"]. */
  brandAliases: string[];
  strengthMg: number;
  /** tablet / capsule / syrup ... */
  form: string;
  times: DoseTime[];
  /** ISO date (YYYY-MM-DD). After this date the course is over. */
  courseEndDate: string;
}

// ---------- Vision / label parsing ----------

export interface LabelParse {
  /** Name as printed on the label (may be a brand). */
  drug_name: string;
  /** Strength text as printed, e.g. "500 mg" or "0.5 g". */
  strength_text: string;
  /** YYYY-MM-DD or null if not readable. */
  expiry_date: string | null;
  /** More than one medicine bottle in frame. */
  multiple_bottles: boolean;
  /** Any bottle visible at all. */
  bottle_visible: boolean;
  /** "good" | "blurry" | "dark" */
  image_quality: "good" | "blurry" | "dark";
  // ---- richer identification fields (optional; added for identify_medicine) ----
  /** Generic (chemical) name when printed separately, e.g. "Metformin HCl". */
  generic_name?: string | null;
  /** tablet / capsule / syrup / injection / strip / bottle ... */
  form?: string | null;
  /** Manufacturer as printed, when readable. */
  manufacturer?: string | null;
  /** What the label says it is FOR, when printed (never inferred). */
  purpose_text?: string | null;
  /** Primary language(s) the label text was read in. */
  label_language?: string | null;
  /** Extra safety text printed on the label (warnings, "Schedule H", etc.). */
  printed_warnings?: string | null;
}

// ---------- Contacts ----------

export interface Contact {
  id: string;
  name: string;
  relation: string;
  /** E.164 or null when no number is on file (delivery is then simulated only). */
  phone: string | null;
  /** Telegram chat id — the zero-verification notify channel (see lib/channels.ts). */
  telegramChatId?: string | null;
}

// ---------- Mega-mind conductor memory ----------

export interface ConversationTurn {
  ts: string;
  role: "user" | "nyra";
  lane?: "live" | "agent" | "fast";
  model?: string;
  text: string;
}

// ---------- Companion-app pairing (glasses <-> app, push notifications) ----------

export interface PairedApp {
  id: string;
  /** Human label, e.g. "Maya's phone". */
  name: string;
  pairedAt: string;
  /** FCM / web-push registration token; null until the app registers it. */
  pushToken: string | null;
  platform: string;
  /**
   * Two-tier pairing hierarchy (nyra_app README): "owner" is Dad's phone —
   * it pairs with the glasses DIRECTLY (device-to-glasses) and only
   * ANNOUNCES its link to the backend via register_owner; "companion" is a
   * family phone that claims a spoken six-digit code and receives alerts
   * only. A claim can never mint an owner.
   */
  role: "owner" | "companion";
}

export interface PairingChallenge {
  /** Six-digit code Nyra speaks aloud. */
  code: string;
  pairingId: string;
  createdAt: string;
  expiresAt: string;
  claimed: boolean;
}

// ---------- Events / notifications ----------

export type Severity = "info" | "warning" | "critical";

export type NotificationType =
  | "dose_taken"
  | "dose_skipped"
  | "medication_warning"
  | "fall_alert"
  | "fall_cancelled"
  | "low_battery"
  | "leave_area"
  | "call_placed"
  | "dose_check_started"
  | "verification_aborted"
  | "info";

export interface EventEntry {
  id: string;
  ts: string;
  /** Which subsystem produced this entry. */
  source: "tool" | "api" | "system" | "transcript" | "language" | "verification" | "sos" | "twilio" | "maps" | "transit" | "push" | "pair" | "vision";
  type: string;
  message: string;
  severity: Severity;
  data?: Record<string, unknown>;
}

export interface AlertCard {
  id: string;
  ts: string;
  type: NotificationType;
  title: string;
  body: string;
  severity: Severity;
  simulated: boolean;
  /** Per-contact fan-out results (SOS / family notifications). */
  fanout?: FanoutResult[];
}

export interface FanoutResult {
  contact: string;
  channel: "sms" | "voice";
  simulated: boolean;
  ok: boolean;
  detail: string;
}

// ---------- Verification (see lib/verification.ts for the machine) ----------

export type {
  VerificationStateName,
  VerificationEvent,
  VerificationEffect,
  VerificationSession,
  VerificationContext,
  MatchResult,
} from "./verification";
