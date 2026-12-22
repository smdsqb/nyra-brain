/**
 * lib/nyra-tools.ts — client-side tool executor for the Live session, plus the
 * verification/sos client flows. Tools that need server state use the REST
 * endpoints (which the ESP32 glasses will call the same way — device contract).
 */

import type { MediaSource } from "./sources";
import { doseKeyOf, type VerificationSession } from "./verification";

export interface ToolLog {
  (source: string, type: string, message: string, data?: Record<string, unknown>): void;
}

export interface ToolCtx {
  log: ToolLog;
  /** Have Nyra say something (injects an [nyra-system] "Say exactly" directive). */
  speak: (text: string) => void;
  /** Direct, untagged user text into the session (rarely needed). */
  injectUserText: (text: string) => void;
  source: () => MediaSource | null;
  isLive: () => boolean;
}

// ---------------------------------------------------------------------------
// Language detection (script-based heuristic, logged per user turn)
// ---------------------------------------------------------------------------

export function detectLanguage(text: string): string {
  if (/[\u0980-\u09FF]/.test(text)) return "Bengali";
  if (/[\u0900-\u097F]/.test(text)) return "Hindi (Devanagari)";
  if (/[\u0B80-\u0BFF]/.test(text)) return "Tamil";
  if (/[\u0C00-\u0C7F]/.test(text)) return "Telugu";
  if (/[\u0A00-\u0A7F]/.test(text)) return "Punjabi";
  if (/[\u0600-\u06FF]/.test(text)) return "Arabic/Urdu script";
  if (/[\u4E00-\u9FFF]/.test(text)) return "Chinese";
  // Latin script — English vs Hinglish cannot be separated reliably; say so honestly.
  const hinglish = /\b(kya|hai|hain|nahi|nahin|theek|achha|acha|mat|karo|kar|mera|meri|aap|tum|mujhe|kaise|kaisa|bhai|didi|yaar)\b/i;
  if (hinglish.test(text)) return "Hinglish (Latin script)";
  return "English (Latin script)";
}

// ---------------------------------------------------------------------------
// Verification client flow: executes state-machine effects against the harness
// ---------------------------------------------------------------------------

const BOTTLE_SHOWN_DELAY_MS = 2200;

export interface VerificationDriver {
  /** Start the dose-verification flow (POST start, then execute effects). */
  start(): Promise<void>;
  /** true when the machine is waiting for a yes/no (WRONG_TIME confirm). */
  readonly awaitingConfirm: boolean;
  handleUserUtterance(text: string): void;
  stop(): void;
}

interface VerificationResponse {
  session: VerificationSession;
  effects: {
    kind: string;
    text?: string;
    count?: number;
    notificationType?: string;
    message?: string;
    severity?: string;
    key?: string;
  }[];
}

/** Drive POST /api/verification and execute its effects (speak/capture/parse loop). */
export function createVerificationDriver(ctx: ToolCtx): VerificationDriver {
  let active = false;
  let confirming = false;
  let cancelled = false;

  async function post(action: string, payload: Record<string, unknown> = {}): Promise<VerificationResponse | null> {
    try {
      const res = await fetch("/api/verification", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        ctx.log("verification", "api_error", `action ${action} failed`, body);
        return null;
      }
      return (await res.json()) as VerificationResponse;
    } catch (err) {
      ctx.log("verification", "network_error", `action ${action} failed`, { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  function applyEffects(effects: VerificationResponse["effects"], depth: number): void {
    for (const effect of effects) {
      switch (effect.kind) {
        case "speak":
          if (effect.text) ctx.speak(effect.text);
          break;
        case "haptic":
          if (typeof navigator !== "undefined" && "vibrate" in navigator) navigator.vibrate(200);
          ctx.log("verification", "haptic", "haptic event fired (200 ms)");
          break;
        case "capture_frames": {
          if (cancelled || depth > 4) return;
          void (async () => {
            await new Promise((r) => setTimeout(r, BOTTLE_SHOWN_DELAY_MS));
            if (cancelled) return;
            await post("bottle_shown");
            const src = ctx.source();
            const frames = src ? await src.captureBurst(effect.count ?? 3, 350) : [];
            ctx.log("verification", "capture", `captured ${frames.length} label frames`);
            await post("frames_captured");
            if (frames.length === 0) {
              await post("parse_failed", { reason: "camera produced no frames" });
              return;
            }
            try {
              const res = await fetch("/api/parse-label", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ frames }),
              });
              const body = (await res.json()) as { ok?: boolean; parse?: unknown; error?: string };
              ctx.log("api", "parse_label", body.ok ? "vision label parse ok" : `vision parse failed: ${body.error ?? "?"}`, body as Record<string, unknown>);
              if (body.ok && body.parse) {
                await post("label_parsed", { label: body.parse });
              } else {
                await post("parse_failed", { reason: body.error ?? "label parse failed" });
              }
            } catch (err) {
              await post("parse_failed", { reason: err instanceof Error ? err.message : String(err) });
            }
          })();
          break;
        }
        default:
          // notify / record_dose_taken / log effects are applied server-side.
          break;
      }
    }
  }

  return {
    async start() {
      if (active) {
        ctx.log("verification", "busy", "verification already active");
        return;
      }
      active = true;
      cancelled = false;
      const res = await post("start");
      if (res) applyEffects(res.effects, 0);
    },
    get awaitingConfirm() {
      return confirming;
    },
    handleUserUtterance(text: string) {
      if (!active || !confirming) return;
      const yes = /\b(yes|yeah|haan|ha|han|sure|ok|okay|ji|haanji|sahi|take it)\b/i;
      const no = /\b(no|nope|nahi|nahin|mat|don'?t|not now|rehne do|chhodo)\b/i;
      const confirmed = yes.test(text) && !no.test(text);
      if (yes.test(text) || no.test(text)) {
        confirming = false;
        ctx.log("verification", "confirm_scanned", `user utterance scanned: confirmed=${confirmed}`);
        void post("user_confirmed", { confirmed }).then((res) => {
          if (res) applyEffects(res.effects, 0);
        });
      }
    },
    stop() {
      cancelled = true;
      active = false;
      confirming = false;
      void post("cancel");
    },
  };
}

// ---------------------------------------------------------------------------
// SOS / fall flow
// ---------------------------------------------------------------------------

export interface SosDriver {
  run(source: string): Promise<void>;
  /** true while the 60 s cancel window is open. */
  cancelOpen(): boolean;
  cancel(): Promise<void>;
}

interface GeolocationLike {
  coords: { latitude: number; longitude: number; accuracy?: number };
}

export function createSosDriver(ctx: ToolCtx): SosDriver {
  let cancelDeadline = 0;

  async function getLocation(): Promise<GeolocationLike | null> {
    if (typeof navigator === "undefined" || !navigator.geolocation) return null;
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ coords: pos.coords }),
        () => resolve(null),
        { timeout: 5000, maximumAge: 30000 },
      );
    });
  }

  return {
    async run(source: string): Promise<void> {
      const src = ctx.source();
      const photos = src ? await src.captureBurst(2, 400) : [];
      ctx.log("sos", "evidence", `captured ${photos.length} evidence photos (${source})`);
      const loc = await getLocation();
      ctx.log("sos", "location", loc ? `${loc.coords.latitude.toFixed(5)}, ${loc.coords.longitude.toFixed(5)} (±${loc.coords.accuracy ?? "?"} m)` : "location unavailable");

      try {
        const res = await fetch("/api/notify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "fall_alert",
            title: "FALL DETECTED — SOS",
            message: "Nyra detected a fall. Photos captured; attempting contact.",
            severity: "critical",
            fanout: true,
            voice: true,
            data: {
              source,
              photos: photos.length,
              location: loc ? { lat: loc.coords.latitude, lng: loc.coords.longitude, accuracy: loc.coords.accuracy ?? null } : null,
            },
          }),
        });
        const body = (await res.json()) as { alert?: { fanout?: { contact: string; channel: string; simulated: boolean; ok: boolean; detail: string }[] }; error?: string };
        ctx.log("sos", "fanout", "fall alert fan-out complete", body.alert?.fanout as unknown as Record<string, unknown>);
      } catch (err) {
        ctx.log("sos", "fanout_error", `fan-out failed`, { error: err instanceof Error ? err.message : String(err) });
      }

      ctx.speak("Maya has been told, help is coming. Please stay where you are — I am right here with you. If you are actually fine, just say: I'm okay.");
      cancelDeadline = Date.now() + 60_000;
    },
    cancelOpen(): boolean {
      return Date.now() < cancelDeadline;
    },
    async cancel(): Promise<void> {
      cancelDeadline = 0;
      ctx.log("sos", "cancel", "cancel accepted within 60 s window");
      try {
        await fetch("/api/notify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "fall_cancelled", title: "SOS cancelled", message: "User said they are okay within the 60 s window. Standing down.", severity: "info", fanout: false }),
        });
        ctx.speak("Good, you are okay. I have told the family it was a false alarm. I am still here if you need me.");
      } catch (err) {
        ctx.log("sos", "cancel_error", "cancel notify failed", { error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The tool executor handed to NyraLive.onToolCall
// ---------------------------------------------------------------------------

export interface ExecutorDeps {
  ctx: ToolCtx;
  verification: VerificationDriver;
  sos: SosDriver;
  onReadAloud: () => Promise<string[]>;
  /** Deliberate closer look: burst-capture frames and stream them into the session. */
  onLookAround: () => Promise<string[]>;
}

interface ContactListResponse {
  contacts?: { id: string; name: string; relation: string; phone: string | null }[];
}

/**
 * Device location for live-session tool calls, FAST: the Live model holds
 * its turn open while this runs, and Gemini gives up waiting around 8 s.
 * 2.5 s cap + a 2 min cached position keeps the whole tool round-trip inside
 * that budget. Named origins ("from X") skip this entirely.
 */
function deviceOriginFast(): Promise<{ lat: number; lng: number } | null> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) return resolve(null);
    let done = false;
    const finish = (v: { lat: number; lng: number } | null) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    navigator.geolocation.getCurrentPosition(
      (pos) => finish({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => finish(null),
      { timeout: 2500, maximumAge: 120_000 },
    );
    setTimeout(() => finish(null), 2600);
  });
}

export function createToolExecutor(deps: ExecutorDeps) {
  const { ctx, verification, sos, onReadAloud, onLookAround } = deps;
  const unknownCallAttempts = new Map<string, number>();

  async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, init);
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  return async function executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (name) {
      case "read_aloud": {
        const frames = await onReadAloud();
        return {
          ok: frames.length > 0,
          frames_sent: frames.length,
          instruction:
            "The frames are now in your video context. Read ALL visible text aloud verbatim — labels, bills, currency notes alike — in the user's language. If the text is blurry or too dark, ask the user to hold steady or move to better light, capture once more, and then read.",
        };
      }

      case "look_around": {
        const frames = await onLookAround();
        return {
          ok: frames.length > 0,
          frames_sent: frames.length,
          instruction:
            "The frames are now in your video context. Describe what you see — naturally, in your own voice, in the user's language. If the user asked about something specific, answer it from the frames. If the frames are blurry or too dark, ask the user to hold steady or move to better light and look once more.",
        };
      }

      case "identify_medicine": {
        const frames = await onReadAloud();
        if (frames.length === 0) {
          return {
            ok: false,
            instruction: "The camera produced no frames. Ask the user to hold the medicine up facing the camera and try again.",
          };
        }
        try {
          const res = await fetch("/api/parse-label", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ frames }),
          });
          const body = (await res.json()) as {
            ok?: boolean;
            parse?: { drug_name?: string; strength_text?: string; multiple_bottles?: boolean };
            match?: { line?: string; matched?: boolean };
            registry?: { displayName?: string; kind?: string; ingredients?: string[]; strengthOk?: boolean | null; source?: string } | null;
            error?: string;
          };
          ctx.log("api", "identify_medicine", body.ok ? `label read: ${body.parse?.drug_name ?? "?"} ${body.parse?.strength_text ?? ""}` : `identify failed: ${body.error ?? "?"}`, body as Record<string, unknown>);
          if (!body.ok || !body.match?.line) {
            return {
              ok: false,
              instruction: "The label could not be read. Tell the user calmly to hold the pack steady facing the camera in better light, and try again. NEVER guess which medicine it is.",
            };
          }
          if (body.parse?.multiple_bottles) {
            return {
              ok: true,
              matched: body.match.matched ?? false,
              line: body.match.line,
              instruction:
                `More than one medicine was visible. Say calmly: "I can see more than one pack — hold up just the one you want me to check, a little closer to the camera." Do NOT read the verdict for the wrong pack: repeat the check once a single pack fills the frame. The tentative read was: ${body.match.line}`,
            };
          }
          return {
            ok: true,
            matched: body.match.matched ?? false,
            line: body.match.line,
            registry: body.registry ?? null,
            // The line is built server-side from what was actually read and is
            // safe to say verbatim — schedule verdict first; when the pack is
            // not on the schedule the line already carries the official
            // government-registry identification instead. Amplify safety only.
            instruction: `Say exactly this, then stop: "${body.match.line}" If it was a match and the pack is still in view, you may add one warm sentence offering to check whether this is the dose time. NEVER name a medicine, strength or purpose that is not in the verdict. If the line mentions a strength mismatch or the pharmacist, give that warning exactly as written.`,
          };
        } catch (err) {
          return {
            ok: false,
            instruction: `The label service did not answer (${err instanceof Error ? err.message : String(err)}). Tell the user calmly and suggest trying again in a moment.`,
          };
        }
      }

      case "start_medication_verification": {
        void verification.start();
        return { ok: true, detail: "Verification state machine started server-side; harness drives the photo/parse loop. Follow the [nyra-system] directives for what to say." };
      }

      case "sos_fall": {
        void sos.run(String(args.source ?? "voice"));
        return { ok: true, detail: "SOS flow started: photos, location, family fan-out; reassurance directive issued." };
      }

      case "call_contact": {
        const contactName = String(args.contact_name ?? "").trim();
        const list = await fetchJson<ContactListResponse>("/api/contacts");
        const contacts = list.contacts ?? [];
        const hit = contacts.find(
          (c) =>
            c.name.toLowerCase() === contactName.toLowerCase() ||
            c.name.toLowerCase().includes(contactName.toLowerCase()) ||
            contactName.toLowerCase().includes(c.name.toLowerCase()),
        );
        if (!hit) {
          const attempts = (unknownCallAttempts.get(contactName.toLowerCase()) ?? 0) + 1;
          unknownCallAttempts.set(contactName.toLowerCase(), attempts);
          if (attempts === 1) {
            ctx.log("tool", "call_unknown", `"${contactName}" not in contacts (attempt 1 — ask once)`);
            return {
              ok: false,
              known: false,
              instruction: `"${contactName}" is not in the contacts list. Ask the user once who they meant. If it is still unknown, read out the contacts list: ${contacts.map((c) => c.name).join(", ")}.`,
            };
          }
          ctx.log("tool", "call_unknown", `"${contactName}" still unknown (attempt ${attempts} — offer the list)`);
          return {
            ok: false,
            known: false,
            instruction: `Still unknown. Read out the contacts list warmly: ${contacts.map((c) => c.name).join(", ")}.`,
          };
        }
        ctx.speak(`Calling ${hit.name} now.`);
        ctx.log("tool", "call_announced", `announced "Calling ${hit.name} now" BEFORE dialing`);
        const res = await fetchJson<{ alert?: Record<string, unknown> }>("/api/notify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "call_placed",
            title: `Calling ${hit.name}`,
            message: `Voice call to ${hit.name} (${hit.relation}).`,
            severity: "info",
            fanout: true,
            voice: true,
            fanoutContactId: hit.id,
            data: { contact: hit.name, phone_on_file: hit.phone !== null },
          }),
        });
        return { ok: true, known: true, contact: hit.name, announced: true, alert: res.alert ?? null };
      }

      case "get_directions": {
        const destination = String(args.destination ?? "").trim();
        const originText = String(args.origin ?? "").trim();
        const origin = originText ? null : await deviceOriginFast();
        const res = await fetchJson<{ ok: boolean; source: string; summary: string; steps: string[]; traffic: string; error?: string }>("/api/directions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ destination, origin, originText: originText || undefined }),
        });
        ctx.log("maps", "directions", `"${destination}" via ${res.source}: ${res.ok ? res.summary : res.error}`, { steps: res.steps });
        if (!res.ok) {
          return {
            ok: false,
            error: res.error ?? "No route found.",
            instruction:
              "Be brief and useful, not apologetic: say which part failed in plain words, then EITHER ask for the missing start point once OR give your best general guidance (main road, MRT line, rough direction) clearly labelled as from your own knowledge, not live data. Do not repeat a bare 'I could not pull it up'.",
          };
        }
        return {
          ok: true,
          source: res.source,
          traffic: res.traffic,
          summary: res.summary,
          steps: res.steps,
          instruction:
            "REAL route data just arrived — give it, do not apologise for it and do not say you could not fetch directions. Speak senior-calm: total time first, then the first 2-3 steps, one turn or landmark at a time, no jargon. Offer the rest. Mention live traffic only if traffic === 'available'.",
        };
      }

      case "get_transit": {
        const query = String(args.query ?? "").trim();
        // Device location as origin (the query's "from X" wins if present —
        // the server parses it out). Capped at 2.5 s: the Live model is
        // holding its turn open for this answer.
        const origin = await deviceOriginFast();
        const res = await fetchJson<{ live: boolean; source: string; answer: string | null; note?: string }>("/api/transit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, origin }),
        });
        ctx.log("transit", "transit_query", `"${query}" live=${res.live} source=${res.source}${res.note ? ` — ${res.note}` : ""}`);
        if (!res.live) {
          if (res.note?.includes("no origin")) {
            return {
              ok: false,
              live: false,
              instruction:
                "You need to know where the user is starting from. Ask the user once where they are starting from (or which stop), then call get_transit again with 'from <place> to <destination>' in the query.",
            };
          }
          return {
            ok: true,
            live: false,
            note: res.note,
            instruction:
              "NO live data this time. Be honest but NOT apologetic and do not say 'I could not pull it up' twice for the same ask: name what the feeds did not have in one short clause, then give genuinely known general guidance clearly labelled as from your own knowledge (typical frequency, line names) WITHOUT invented times, and one concrete next step (station display, operator app). Keep it short.",
          };
        }
        return {
          ok: true,
          live: true,
          data: res.answer,
          instruction:
            "LIVE data just arrived — read `data` aloud NOW with the numbers, first. NEVER say you could not fetch data, never apologise for a delay, never mention 'trying' — the data is here. If the user asked for trains and `data` shows buses (or vice versa), say that plainly in one clause ('my feed shows the buses at that stop, no train departures') and then give the times. Answer any follow-up (which one to take) from this same data.",
        };
      }

      case "notify_family": {
        const notificationType = String(args.notification_type ?? "info");
        const message = String(args.message ?? "Notification from Nyra");
        const severity = String(args.severity ?? "info");
        const res = await fetchJson<{ alert?: Record<string, unknown>; fanout?: unknown }>("/api/notify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: notificationType, title: notificationType.replaceAll("_", " "), message, severity }),
        });
        ctx.log("api", "notify_family", `${notificationType}: ${message}`, res.alert as unknown as Record<string, unknown>);
        return { ok: true, delivered: res.alert ?? null };
      }

      case "remember": {
        const key = String(args.key ?? "");
        const value = String(args.value ?? "");
        await fetchJson("/api/memory", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key, value }),
        });
        ctx.log("api", "memory_set", `${key} = ${value}`);
        return { ok: true, remembered: { key, value } };
      }

      case "recall_memory": {
        const res = await fetchJson<{ memory: Record<string, string> }>("/api/memory");
        const entries = Object.entries(res.memory);
        ctx.log("api", "memory_recall", `${entries.length} item(s) recalled`, res.memory);
        return {
          ok: true,
          memory: res.memory,
          instruction: entries.length
            ? "Tell the user what you remember about them, warmly, in their language, using the memory JSON."
            : "Say gently that you do not remember anything about them yet.",
        };
      }

      default:
        ctx.log("tool", "unknown_tool", `unknown tool ${name}`);
        return { ok: false, error: `Unknown tool: ${name}` };
    }
  };
}

/** Dose-taken key helper re-exported for the harness page (record keeping). */
export { doseKeyOf };
