"use client";

/**
 * app/page.tsx — THE TEST HARNESS (single page, zero design effort).
 *
 * Video preview + 1 fps feed + capture, mic meter + mute, transcript,
 * TOOL EVENT LOG, status chips (connection, voice RTT, language, session time),
 * test buttons, and the alert-card area (future caregiver app placeholder).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { NyraLive, type ConnState } from "@/lib/live-client";
import { createSource, type MediaSource } from "@/lib/sources";
import { createSosDriver, createToolExecutor, createVerificationDriver, detectLanguage, type SosDriver, type ToolLog, type VerificationDriver } from "@/lib/nyra-tools";

type Alert = {
  id: string;
  ts: string;
  type: string;
  title: string;
  body: string;
  severity: "info" | "warning" | "critical";
  simulated: boolean;
  fanout?: { contact: string; channel: string; simulated: boolean; ok: boolean; detail: string }[];
};

type LogRow = { id: number; ts: string; source: string; type: string; message: string; data?: Record<string, unknown> };
type TranscriptRow = { id: number; ts: string; role: "user" | "nyra"; text: string };

let rowSeq = 0;
function nextRowId(): number {
  rowSeq += 1;
  return rowSeq;
}

function hhmmss(iso: string): string {
  return iso.slice(11, 19);
}

const TEST_SCHEDULE = [
  { drugGeneric: "metformin", brandAliases: ["Glycomet", "Glucophage"], strengthMg: 500, form: "tablet", times: ["morning", "evening"], courseEndDate: "2027-06-30" },
  { drugGeneric: "telmisartan", brandAliases: ["Telma 40"], strengthMg: 40, form: "tablet", times: ["morning"], courseEndDate: "2027-06-30" },
];

const TEST_MEMORY = [
  { key: "user_name", value: "Test Uncle (demo persona — replace via POST /api/memory)" },
  { key: "morning_routine", value: "tea on the balcony around 7 am" },
  { key: "call_preference", value: "prefers Maya for medical questions" },
];

export default function HarnessPage() {
  // ---- state ----
  const [connState, setConnState] = useState<ConnState>("disconnected");
  const [connDetail, setConnDetail] = useState<string>("");
  const [muted, setMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [latencyLast, setLatencyLast] = useState<number | null>(null);
  const [latencyAvg, setLatencyAvg] = useState<number | null>(null);
  const [language, setLanguage] = useState<string>("—");
  const [sessionStart, setSessionStart] = useState<number | null>(null);
  const [sessionSecs, setSessionSecs] = useState(0);
  const [transcript, setTranscript] = useState<TranscriptRow[]>([]);
  const [partialUser, setPartialUser] = useState("");
  const [partialNyra, setPartialNyra] = useState("");
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [verifyState, setVerifyState] = useState<string>("IDLE");
  const [sosWindow, setSosWindow] = useState(false);
  const [textInput, setTextInput] = useState("");
  const [busy, setBusy] = useState(false);

  // ---- refs ----
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sourceRef = useRef<MediaSource | null>(null);
  const liveRef = useRef<NyraLive | null>(null);
  const fpsTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const visionHeartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const watchmanTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const glanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sosTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);

  // ---- logging (client log + persisted server event) ----
  const logRow = useCallback((source: string, type: string, message: string, data?: Record<string, unknown>) => {
    const row: LogRow = { id: nextRowId(), ts: new Date().toISOString(), source, type, message, ...(data ? { data } : {}) };
    setLogs((prev) => [...prev.slice(-400), row]);
    void fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source, type, message, ...(data ? { data } : {}) }),
    }).catch(() => undefined);
  }, []);

  // ---- tool context + drivers (exist even without a live session) ----
  const toolCtx = useRef({
    log: logRow as ToolLog,
    speak: (text: string) => {
      const live = liveRef.current;
      if (live?.isLive()) {
        live.sendDirective(`Say exactly: ${text}`);
        logRow("system", "directive", `→ Nyra: "${text}"`);
      } else {
        logRow("system", "directive_offline", `[no live session] Nyra would say: "${text}"`);
      }
    },
    injectUserText: (text: string) => liveRef.current?.sendUserText(text),
    source: () => sourceRef.current,
    isLive: () => Boolean(liveRef.current?.isLive()),
  });

  const verificationRef = useRef<VerificationDriver | null>(null);
  const sosRef = useRef<SosDriver | null>(null);
  if (!verificationRef.current) {
    verificationRef.current = createVerificationDriver(toolCtx.current);
  }
  if (!sosRef.current) {
    sosRef.current = createSosDriver(toolCtx.current);
  }

  const burstAndSend = useCallback(async (): Promise<string[]> => {
    const src = sourceRef.current;
    if (!src) return [];
    // 2 frames @ 220 ms: keeps the deliberate look without stalling the
    // reply — the typed-message path runs this BEFORE the text reaches her,
    // so every 100 ms here is user-perceived latency (the 14:33 complaint).
    const frames = await src.captureBurst(2, 220);
    frames.forEach((f) => liveRef.current?.sendImage(f));
    logRow("tool", "frames_sent", `captured + streamed ${frames.length} frame(s) into the live session`);
    return frames;
  }, [logRow]);

  /** Nyra's deliberate closer look — same burst, logged as look_around. */
  const lookAroundAndSend = useCallback(async (): Promise<string[]> => {
    const frames = await burstAndSend();
    logRow("tool", "look_around", `Nyra took a deliberate look: ${frames.length} sharp frame(s) streamed`);
    return frames;
  }, [burstAndSend, logRow]);

  /** True while Nyra's voice is playing — cue directives must NOT fire then:
   *  injecting a turn mid-speech acts as barge-in and drains her playback
   *  (the log showed a megamind cue cutting off the transit answer). */
  const speakingRef = useRef(false);
  const lastReactionCheckAt = useRef(0);
  const reactionTimerRef = useRef<number | null>(null);

  /** REACTION CHECK (the user's request): after Nyra answers the user, she
   *  looks at the camera to read their reaction — do they need something
   *  else, did they look puzzled? Streams fresh frames + a soft directive.
   *  Only fires when the turn contained USER input, so cue/tool turns cannot
   *  recurse it, and at most once per 15 s. */
  const scheduleReactionCheck = useCallback(() => {
    if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
    reactionTimerRef.current = window.setTimeout(async () => {
      const live = liveRef.current;
      // EVERY user turn gets its reaction read (the user's explicit request);
      // the 6 s guard only stops double-fires when turns flush in a burst.
      if (!live || Date.now() - lastReactionCheckAt.current < 6_000) return;
      lastReactionCheckAt.current = Date.now();
      const frames = await burstAndSend();
      if (frames.length === 0) return;
      live.sendDirective(
        "You just finished replying and fresh camera frames of the user's reaction are now in your view. " +
        "Read their reaction carefully: if they seem puzzled, unsure, dissatisfied, or like they want more, " +
        "acknowledge it — one short natural sentence responding to what you see. " +
        "If they look satisfied or are already typing something new, keep quiet and keep listening. " +
        "Never invent a reaction you cannot actually see.",
      );
      logRow("vision", "reaction_check", "Nyra is reading the user's reaction after her reply");
    }, 2500);
  }, [burstAndSend, logRow]);

  const pendingToolRef = useRef(false);
  const executeToolRef = useRef<((name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) | null>(null);
  if (!executeToolRef.current) {
    executeToolRef.current = createToolExecutor({
      ctx: toolCtx.current,
      verification: verificationRef.current,
      sos: sosRef.current,
      onReadAloud: async () => burstAndSend(),
      onLookAround: async () => lookAroundAndSend(),
    });
  }

  // ---- transcript flush at end of each model turn ----
  /** Last time the USER acted (typed or spoke) — proactive cues hold back for 15 s after. */
  const lastUserInteractionAt = useRef(0);
  /** Last time NYRA finished a turn — cues also hold back after her speech,
   *  so she never jumps in mid-conversation like the 14:34:46 "Hello there". */
  const lastNyraTurnAt = useRef(0);

  const flushTurn = useCallback(() => {
    const live = liveRef.current;
    if (!live) return;
    const userText = live.userBuf.trim();
    const nyraText = live.nyraBuf.trim();
    if (userText) {
      lastUserInteractionAt.current = Date.now();
      setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "user", text: userText }]);
      const lang = detectLanguage(userText);
      setLanguage(lang);
      logRow("language", "turn_language", `user turn language detected: ${lang}`, { text: userText.slice(0, 120) });
      // SOS cancel scan: "I'm okay" within the 60 s window.
      if (sosRef.current?.cancelOpen() && /\bi'?m okay|i am okay|main theek hoon|main theek\b/i.test(userText)) {
        void sosRef.current.cancel();
      }
      // Verification yes/no scan (WRONG_TIME confirm gate).
      verificationRef.current?.handleUserUtterance(userText);
    }
    if (nyraText) {
      setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "nyra", text: nyraText }]);
    }
    const userSpoke = Boolean(userText);
    live.userBuf = "";
    live.nyraBuf = "";
    setPartialUser("");
    setPartialNyra("");
    if (nyraText) lastNyraTurnAt.current = Date.now();
    // She answered the user — now read their reaction off the camera.
    if (userSpoke && nyraText) scheduleReactionCheck();
  }, [logRow, scheduleReactionCheck]);

  // ---------------------------------------------------------------------------
  // Mega-mind typed path: with no Live session, text still reaches Nyra via
  // /api/agent (router -> agent/fast lane). Voice lives in the Live session.
  // ---------------------------------------------------------------------------

  const sendToAgent = useCallback(async (text: string) => {
    lastUserInteractionAt.current = Date.now();
    setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "user", text: `${text} (typed)` }]);
    try {
      const origin = await new Promise<{ lat: number; lng: number } | null>((resolve) => {
        if (typeof navigator === "undefined" || !navigator.geolocation) return resolve(null);
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
          () => resolve(null),
          { timeout: 5000, maximumAge: 60000 },
        );
      });
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, origin }),
      });
      const body = (await res.json()) as { reply?: string; lane?: string; model?: string; toolsUsed?: string[]; error?: string };
      if (!res.ok || !body.reply) {
        logRow("system", "agent_error", body.error ?? `HTTP ${res.status}`);
        setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "nyra", text: "(technical trouble — check the tool log)" }]);
        return;
      }
      logRow("megamind", "lane_answer", `${body.lane} lane (${body.model})${body.toolsUsed?.length ? ` tools: ${body.toolsUsed.join(", ")}` : ""}`);
      const reply = body.reply;
      setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "nyra", text: reply }]);
    } catch (err) {
      logRow("system", "agent_error", err instanceof Error ? err.message : String(err));
    }
  }, [logRow]);

  // ---- connect / disconnect ----
  const disconnect = useCallback(() => {
    if (fpsTimerRef.current) {
      clearInterval(fpsTimerRef.current);
      fpsTimerRef.current = null;
    }
    if (visionHeartbeatRef.current) {
      clearInterval(visionHeartbeatRef.current);
      visionHeartbeatRef.current = null;
    }
    if (watchmanTimerRef.current) {
      clearInterval(watchmanTimerRef.current);
      watchmanTimerRef.current = null;
    }
    if (glanceTimerRef.current) {
      clearTimeout(glanceTimerRef.current);
      glanceTimerRef.current = null;
    }
    if (sosTimerRef.current) {
      clearInterval(sosTimerRef.current);
      sosTimerRef.current = null;
    }
    liveRef.current?.close();
    liveRef.current = null;
    sourceRef.current?.stop();
    sourceRef.current = null;
    setMuted(false);
    setLevel(0);
    setSessionStart(null);
    setConnState("disconnected");
  }, []);

  const connect = useCallback(async () => {
    if (connState === "connecting" || connState === "connected") return;
    setBusy(true);
    setConnDetail("");
    try {
      // 1) media source (laptop webcam + mic)
      const source = createSource("laptop");
      sourceRef.current = source;
      await source.start({
        onAudioChunk: (b64) => liveRef.current?.sendAudioChunk(b64),
        onLevel: (l) => setLevel(l),
      });
      if (videoRef.current) source.attachVideo(videoRef.current);

      // 2) live session (direct browser -> Gemini via ephemeral token)
      const live = new NyraLive({
        onConnState: (s, detail) => {
          setConnState(s);
          setConnDetail(detail ?? "");
        },
        onUserTranscriptDelta: (t) => setPartialUser((prev) => prev + t),
        onNyraTranscriptDelta: (t) => setPartialNyra((prev) => prev + t),
        onTurnComplete: () => {
          speakingRef.current = false;
          flushTurn();
        },
        onAudioOutStart: () => {
          speakingRef.current = true;
        },
        onLatency: (sec) => {
          setLatencyLast(sec);
          setLatencyAvg((prev) => (prev === null ? sec : Math.round((0.3 * sec + 0.7 * prev) * 100) / 100));
        },
        onInterrupted: () => {
          speakingRef.current = false;
        },
        onToolCall: async (name, args) => {
          pendingToolRef.current = true; // megamind cues hold while a tool runs
          try {
            return (await executeToolRef.current?.(name, args)) ?? { ok: false, error: "executor not ready" };
          } finally {
            pendingToolRef.current = false;
          }
        },
        onLog: (source, message, detail) => logRow(source, "live", message, detail),
      });
      liveRef.current = live;
      await live.connect();
      setSessionStart(Date.now());

      // 3) FULL-TIME video feed to the Live session, env-tuned
      // (NEXT_PUBLIC_VISION_FPS, NEXT_PUBLIC_VISION_RESOLUTION). Default 2 fps
      // MEDIUM rides the 1M TPM budget of the primary Live model (2.5 Flash
      // Native Audio Dialog). Frames downscale to 1280 px for upload;
      // look_around bursts stay full-resolution.
      let framesSent = 0;
      const visionFps = Math.max(1, Number(process.env.NEXT_PUBLIC_VISION_FPS ?? 2));
      fpsTimerRef.current = setInterval(() => {
        const src = sourceRef.current;
        const f = src?.captureFrame(1280);
        if (f) {
          liveRef.current?.sendImage(f);
          framesSent += 1;
        }
      }, Math.round(1000 / visionFps));
      // Vision heartbeat: proof in the tool log that frames really flow.
      visionHeartbeatRef.current = setInterval(() => {
        if (framesSent > 0) logRow("vision", "feed_health", `${framesSent} frames streamed to the live session in the last 30 s (${visionFps} fps, proactive eyes on)`);
        else logRow("vision", "feed_health", "warning: NO frames captured in the last 30 s — camera blocked or tab hidden?", undefined);
        framesSent = 0;
      }, 30_000);

      // 3c) ATTENTION GLANCES — random occasional DELIBERATE looks (2-3 sharp
      // frames) layered on top of the 2 fps feed, so the user always FEELS
      // Nyra's eyes on them between messages. The megamind loop above still
      // decides whether a glance turns into speech; the glance itself is
      // silent. Each cycle re-randomizes 45-90 s so it never feels like a
      // metronome.
      const scheduleGlance = (): void => {
        glanceTimerRef.current = setTimeout(async () => {
          try {
            if (liveRef.current?.isLive() && !speakingRef.current) {
              const frames = await burstAndSend();
              logRow("vision", "attention_glance", `Nyra glanced up at the user (${frames.length} sharp frame(s)) — awake, watching`);
            }
          } finally {
            scheduleGlance();
          }
        }, 45_000 + Math.random() * 45_000);
      };
      scheduleGlance();

      // 3b) MEGAMIND BURST — the continuous real-time check: every 2 s a
      // full-resolution frame goes to the watchman (megamind vision ladder,
      // gemma-first round-robin). A scene-change gate (48x27 pixel diff)
      // makes static scenes FREE, so changed frames get the quota: gestures,
      // movements, new people, lights. The megamind decides whether what it
      // sees deserves Nyra's voice RIGHT NOW and speaks through the live
      // session itself. She reacts to every wave, every smile, every gesture.
      const diffCanvas = document.createElement("canvas");
      diffCanvas.width = 48;
      diffCanvas.height = 27;
      const diffCtx = diffCanvas.getContext("2d", { willReadFrequently: true });
      let lastDiff: Uint8ClampedArray | null = null;
      let lastBurstAt = 0;
      const sceneChanged = (): boolean => {
        const v = videoRef.current;
        if (!v || v.readyState < 2 || !diffCtx) return true;
        try {
          diffCtx.drawImage(v, 0, 0, 48, 27);
          const cur = diffCtx.getImageData(0, 0, 48, 27).data;
          if (!lastDiff) {
            lastDiff = new Uint8ClampedArray(cur);
            return true;
          }
          let sum = 0;
          for (let i = 0; i < cur.length; i += 4) {
            sum += Math.abs((cur[i] ?? 0) - (lastDiff[i] ?? 0)) + Math.abs((cur[i + 1] ?? 0) - (lastDiff[i + 1] ?? 0)) + Math.abs((cur[i + 2] ?? 0) - (lastDiff[i + 2] ?? 0));
          }
          lastDiff = new Uint8ClampedArray(cur);
          // Mean channel delta: >4 is real motion, below is sensor noise.
          return sum / ((cur.length / 4) * 3) > 4;
        } catch {
          return true; // diff failure must never suppress the megamind
        }
      };
      // Proactive cues must never arrive STALE: the user's complaint was
      // waving, then typing, getting the typed reply — and THEN hearing about
      // the wave. So a cue is injected only when all of these hold:
      //   - the user has NOT interacted (typed or spoken) in the last 15 s
      //   - the last cue was injected at least 45 s ago
      //   - the vision verdict arrived while still fresh (< 9 s round trip)
      //   - the line differs from the one just spoken
      let burstBusy = false;
      let lastCueInjectedAt = 0;
      let lastCueLine = "";
      watchmanTimerRef.current = setInterval(async () => {
        if (burstBusy) return;
        burstBusy = true;
        try {
          const burstStart = Date.now();
          if (speakingRef.current) return; // a directive now would cut her off
          if (pendingToolRef.current) return; // a fetch is in flight — do not interrupt it
          if (burstStart - lastUserInteractionAt.current < 15_000) return;
          // Her last turn counts as conversation too: the 14:34:46 cue fired
          // 11 s after her reply and derailed an ongoing directions task.
          if (burstStart - lastNyraTurnAt.current < 20_000) return;
          if (burstStart - lastCueInjectedAt < 45_000) return;
          const changed = sceneChanged();
          if (!changed && Date.now() - lastBurstAt < 30_000) return; // static scene — free
          lastBurstAt = Date.now();
          const f = sourceRef.current?.captureFrame();
          if (!f) return;
          const res = await fetch("/api/watchman", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ frame: f }),
          });
          const data = (await res.json().catch(() => null)) as { speak?: boolean; line?: string; model?: string } | null;
          if (!data?.speak || !data.line) return;
          if (Date.now() - lastUserInteractionAt.current < 15_000) return; // interaction began mid-burst
          if (Date.now() - burstStart > 9_000) return; // verdict arrived stale — the moment passed
          if (data.line.slice(0, 40) === lastCueLine.slice(0, 40)) return;
          lastCueInjectedAt = Date.now();
          lastCueLine = data.line;
          logRow("vision", "megamind_cue", `${data.model ?? "megamind"}: ${data.line}`);
          liveRef.current?.sendDirective(data.line);
        } catch {
          /* network hiccup — the next burst retries on its own */
        } finally {
          burstBusy = false;
        }
      }, 2000);

      // 4) SOS cancel-window ticker
      sosTimerRef.current = setInterval(() => setSosWindow(Boolean(sosRef.current?.cancelOpen())), 1000);
      logRow("system", "harness", "session started: mic 16 kHz PCM -> live, full-time video feed active (Nyra's eyes always on)");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setConnState("error");
      setConnDetail(message);
      logRow("system", "harness_error", message);
      sourceRef.current?.stop();
      sourceRef.current = null;
    } finally {
      setBusy(false);
    }
  }, [connState, flushTurn, logRow]);

  // ---- server-side verification/alerts polling ----
  useEffect(() => {
    const poll = setInterval(async () => {
      try {
        const res = await fetch("/api/events?limit=100", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { alerts: Alert[]; verification: { state: string } };
        setAlerts(data.alerts);
        setVerifyState(data.verification.state);
        setSosWindow(Boolean(sosRef.current?.cancelOpen()));
      } catch {
        /* harness keeps running even if polling hiccups */
      }
    }, 3000);
    return () => clearInterval(poll);
  }, []);

  // ---- session duration ticker ----
  useEffect(() => {
    if (sessionStart === null) return;
    const t = setInterval(() => setSessionSecs(Math.floor((Date.now() - sessionStart) / 1000)), 1000);
    return () => clearInterval(t);
  }, [sessionStart]);

  // ---- cleanup on unmount / page hide ----
  useEffect(() => {
    const onHide = () => disconnect();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      if (fpsTimerRef.current) clearInterval(fpsTimerRef.current);
      if (visionHeartbeatRef.current) clearInterval(visionHeartbeatRef.current);
      if (sosTimerRef.current) clearInterval(sosTimerRef.current);
      if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
      if (glanceTimerRef.current) clearTimeout(glanceTimerRef.current);
      liveRef.current?.close();
      sourceRef.current?.stop();
    };
  }, [disconnect]);

  // ---- autoscroll ----
  useEffect(() => {
    if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [logs]);
  useEffect(() => {
    if (transcriptBoxRef.current) transcriptBoxRef.current.scrollTop = transcriptBoxRef.current.scrollHeight;
  }, [transcript]);

  // ---- test buttons ----
  const injectSchedule = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(TEST_SCHEDULE),
      });
      const body = (await res.json()) as { schedule?: unknown[]; errors?: string[] };
      logRow("api", "schedule_injected", `test schedule injected: ${TEST_SCHEDULE.map((t) => `${t.drugGeneric} ${t.strengthMg}mg`).join(", ")}`, body as Record<string, unknown>);
      await fetch("/api/contacts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          replace: true,
          contacts: [
            { name: "Maya", relation: "daughter", phone: null },
            { name: "Arjun", relation: "son", phone: null },
            { name: "Priya", relation: "granddaughter", phone: null },
          ],
        }),
      });
      logRow("api", "contacts_seeded", "demo family contacts seeded (Maya, Arjun, Priya — no numbers on file => simulated delivery)");
      setAlerts((await (await fetch("/api/events?limit=100", { cache: "no-store" })).json() as { alerts: Alert[] }).alerts);
    } finally {
      setBusy(false);
    }
  };

  const simulateDoseTime = () => {
    const hour = new Date().getHours();
    const windowName = hour < 12 ? "morning" : "evening";
    logRow("system", "dose_time_simulated", `simulated ${windowName} dose time`);
    const live = liveRef.current;
    if (live?.isLive()) {
      live.sendDirective(`Dose-time simulation: it is ${windowName} dose time and the user's ${windowName} medicines are due. Run the medication verification procedure NOW using the start_medication_verification tool.`);
    } else {
      logRow("system", "dose_time_offline", "no live session — driving the verification state machine directly");
      void verificationRef.current?.start();
    }
  };

  const simulateFall = () => {
    logRow("system", "fall_simulated", "simulated fall (SOS) pressed");
    void sosRef.current?.run("button");
    const live = liveRef.current;
    if (live?.isLive()) {
      live.sendDirective("The harness simulated a fall event and the SOS flow is running. Acknowledge briefly and keep listening for the user saying they are okay.");
    }
  };

  const clearSession = async () => {
    setBusy(true);
    try {
      await fetch("/api/events", { method: "DELETE" });
      setLogs([]);
      setTranscript([]);
      setAlerts([]);
      setLatencyLast(null);
      setLatencyAvg(null);
      logRow("system", "session_cleared", "server session state cleared (schedule, events, alerts, memory, verification)");
      verificationRef.current?.stop();
    } finally {
      setBusy(false);
    }
  };

  const injectMemory = async () => {
    for (const item of TEST_MEMORY) {
      await fetch("/api/memory", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item) });
    }
    logRow("api", "memory_injected", `session memory injected: ${TEST_MEMORY.map((m) => m.key).join(", ")}`);
  };

  const recallTest = () => {
    const live = liveRef.current;
    if (live?.isLive()) {
      live.sendUserText("What do you remember about me?");
      logRow("system", "recall_test", "session-recall test question injected");
    } else {
      logRow("system", "recall_test", "no live session — connect first");
    }
  };

  const testReadAloud = () => {
    const live = liveRef.current;
    if (live?.isLive()) {
      live.sendDirective("Read-aloud test: the user is holding something with text in front of the camera. Call the read_aloud tool now.");
    } else if (sourceRef.current) {
      void burstAndSend().then((frames) => {
        if (frames.length > 0) liveRef.current?.sendUserText("Read the text in the frames I just sent, aloud, verbatim.");
      });
    } else {
      logRow("system", "read_aloud_test", "start the camera + session first");
    }
  };

  const captureOne = () => {
    const src = sourceRef.current;
    const f = src?.captureFrame();
    if (f) {
      liveRef.current?.sendImage(f);
      logRow("tool", "frame_captured", "manual frame captured + streamed to session");
    } else {
      logRow("tool", "frame_captured", "camera not running");
    }
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    sourceRef.current?.setMuted(next);
    logRow("system", "mute", next ? "microphone muted (chunks suppressed)" : "microphone live");
  };

  const sendText = () => {
    const text = textInput.trim();
    if (!text) return;
    const live = liveRef.current;
    if (live?.isLive()) {
      setTextInput("");
      // ATTENTION AT ENTER (the user's request): Nyra deliberately LOOKS at
      // the user the moment they hit enter. Frames stream BEFORE the text so
      // her reply starts with them already in view; the 2 fps feed keeps her
      // watching until the reply is out; the reaction check fires right
      // after. No directive here — injecting a turn mid-generation barges in
      // and drains her playback (see speakingRef comment above).
      lastUserInteractionAt.current = Date.now();
      void (async () => {
        const frames = await burstAndSend();
        logRow("vision", "attention", `Nyra looked at the user as they typed (${frames.length} sharp frame(s)) — watching until her reply is out`);
        live.sendUserText(text);
        setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "user", text: `${text} (typed)` }]);
      })();
    } else {
      // No Live session? The mega-mind still answers: router -> agent/fast lane.
      setTextInput("");
      void sendToAgent(text);
    }
  };

  // ---- derived ----
  const rttColor = latencyLast === null ? "" : latencyLast < 2 ? "ok" : "warn";
  const connChip = connState === "connected" ? "ok" : connState === "error" ? "bad" : connState === "reconnecting" ? "warn" : "";
  const mmss = `${String(Math.floor(sessionSecs / 60)).padStart(2, "0")}:${String(sessionSecs % 60).padStart(2, "0")}`;

  return (
    <div className="page">
      <h1>NYRA BRAIN — TEST HARNESS</h1>
      <p className="subtitle">
        Mega-mind: Gemini Live (camera full-time, always-on eyes) for presence · free-tier lanes for everything else ·
        typed text reaches Nyra even without a Live session. Voice round-trip target &lt; 2 s.
      </p>

      <div className="chips">
        <span className={`chip ${connChip}`}>CONNECTION <b>{connState.toUpperCase()}</b>{connDetail ? ` · ${connDetail}` : ""}</span>
        <span className={`chip ${rttColor}`}>
          VOICE RTT <b>{latencyLast === null ? "—" : `${latencyLast.toFixed(2)}s`}</b> · avg {latencyAvg === null ? "—" : `${latencyAvg.toFixed(2)}s`} · target &lt;2s
        </span>
        <span className="chip">LANGUAGE <b>{language}</b></span>
        <span className="chip">SESSION <b>{sessionStart ? mmss : "00:00"}</b></span>
        <span className="chip">VERIFY STATE <b>{verifyState}</b></span>
        <span className="chip">SOS CANCEL WINDOW <b>{sosWindow ? "OPEN (say I'm okay)" : "closed"}</b></span>
      </div>

      <div className="btnrow" style={{ marginBottom: 12 }}>
        {connState === "connected" || connState === "connecting" || connState === "reconnecting" ? (
          <button className="danger" onClick={disconnect}>Disconnect session</button>
        ) : (
          <button className="primary" disabled={busy} onClick={() => void connect()}>Connect session (camera + mic + Live)</button>
        )}
      </div>
      {connState === "error" && <div className="err">connect error: {connDetail || "unknown"} — check that GEMINI_API_KEY is set and the browser granted camera/mic.</div>}

      <div className="grid">
        {/* LEFT: video + mic + test buttons */}
        <div>
          <div className="panel">
            <h2>Video preview (webcam)</h2>
            <div className="body">
              <div className="video-wrap">
                <video ref={videoRef} playsInline muted autoPlay />
                <span className="video-tag">full-time video → live session (proactive eyes)</span>
              </div>
              <div className="btnrow" style={{ marginTop: 8 }}>
                <button onClick={captureOne}>Capture frame</button>
              </div>
              <p className="note">
                Camera streams the whole session — Nyra's eyes are always on. She glances whenever she wants (no asking),
                and can call look_around for a sharp burst whenever she decides to.
              </p>
            </div>
          </div>

          <div className="panel">
            <h2>Mic level + mute</h2>
            <div className="body">
              <div className="meter"><div style={{ width: `${Math.min(100, Math.round(level * 400))}%` }} /></div>
              <div className="btnrow" style={{ marginTop: 8 }}>
                <button className={muted ? "warnbtn" : ""} onClick={toggleMute}>{muted ? "Unmute mic" : "Mute mic"}</button>
                <span className="note">16 kHz 16-bit PCM → session · output 24 kHz → speakers</span>
              </div>
            </div>
          </div>

          <div className="panel">
            <h2>Test buttons</h2>
            <div className="body">
              <div className="btnrow" style={{ marginBottom: 8 }}>
                <button className="warnbtn" disabled={busy} onClick={simulateDoseTime}>Simulate dose time</button>
                <button className="danger" disabled={busy} onClick={simulateFall}>Simulate fall (SOS)</button>
                <button disabled={busy} onClick={() => void injectSchedule()}>Inject test schedule</button>
                <button disabled={busy} onClick={() => void clearSession()}>Clear session</button>
              </div>
              <div className="btnrow">
                <button disabled={busy} onClick={() => void verificationRef.current?.start()}>Dose verify (direct)</button>
                <button disabled={busy} onClick={() => void injectMemory()}>Inject memory</button>
                <button onClick={recallTest}>Recall test</button>
                <button onClick={testReadAloud}>Test read-aloud</button>
                <button className={sosWindow ? "warnbtn" : ""} disabled={!sosWindow} onClick={() => void sosRef.current?.cancel()}>Cancel SOS ("I'm okay")</button>
              </div>
            </div>
          </div>

          <div className="panel">
            <h2>Alert cards (family app placeholder)</h2>
            <div className="body">
              {alerts.length === 0 && <span className="note">No alerts yet. SOS, dose results and family notifications appear here.</span>}
              <div className="alerts">
                {alerts.slice().reverse().map((a) => (
                  <div key={a.id} className={`alert ${a.severity}`}>
                    <div className="a-title">{a.title} {a.simulated ? "[SIMULATED]" : "[TWILIO]"}</div>
                    <div>{a.body}</div>
                    {a.fanout && (
                      <div className="a-fanout">
                        {a.fanout.map((f, i) => (
                          <div key={i}>↳ {f.contact} · {f.channel} · {f.simulated ? "SIMULATED" : "LIVE"} · {f.ok ? "ok" : "FAILED"} · {f.detail}</div>
                        ))}
                      </div>
                    )}
                    <div className="a-meta">{hhmmss(a.ts)} · {a.type} · severity {a.severity}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT: transcript + tool log + text input */}
        <div>
          <div className="panel">
            <h2>Conversation transcript</h2>
            <div className="body">
              <div className="transcript" ref={transcriptBoxRef}>
                {transcript.length === 0 && !partialUser && !partialNyra && (
                  <span className="note">Speak, or type below. Nyra mirrors your language automatically.</span>
                )}
                {transcript.map((t) => (
                  <div key={t.id} className={`t-row t-${t.role}`}>
                    <div className="t-role">{t.role === "user" ? "USER" : "NYRA"} · {hhmmss(t.ts)}</div>
                    <div className="t-text">{t.text}</div>
                  </div>
                ))}
                {partialUser && (
                  <div className="t-row t-user">
                    <div className="t-role">USER · speaking…</div>
                    <div className="t-text">{partialUser}▌</div>
                  </div>
                )}
                {partialNyra && (
                  <div className="t-row t-nyra">
                    <div className="t-role">NYRA · speaking…</div>
                    <div className="t-text">{partialNyra}▌</div>
                  </div>
                )}
              </div>
              <div className="btnrow" style={{ marginTop: 8 }}>
                <input
                  type="text"
                  placeholder="Type to Nyra (any language)…"
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") sendText();
                  }}
                />
                <button onClick={sendText}>Send</button>
              </div>
            </div>
          </div>

          <div className="panel">
            <h2>Tool event log</h2>
            <div className="body">
              <div className="toollog" ref={logBoxRef}>
                {logs.length === 0 && <span className="note">Every function call, result, language detection and notification lands here, timestamped.</span>}
                {logs.map((l) => (
                  <div key={l.id} className="log-row">
                    <span className="log-ts">{hhmmss(l.ts)}</span>{" "}
                    <span className={`log-src ${l.type.includes("REFUSED") || l.type.includes("error") || l.type.includes("failed") ? "bad" : l.type.includes("warning") ? "warn" : ""}`}>[{l.source}]</span>{" "}
                    <b>{l.type}</b> — {l.message}
                    {l.data ? <span className="log-ts"> · {JSON.stringify(l.data).slice(0, 220)}</span> : null}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
