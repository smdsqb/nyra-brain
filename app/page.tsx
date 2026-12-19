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
import { getSpeechRecognition, type SpeechRecognitionLike } from "@/lib/web-speech";
import { createSosDriver, createToolExecutor, createVerificationDriver, detectLanguage, type SosDriver, type ToolLog, type VerificationDriver } from "@/lib/nyra-tools";

type LaneInfo = { lane: string; model: string; toolsUsed?: string[] };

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
  const [fpsOn, setFpsOn] = useState(true);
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

  // ---- mega-mind free lanes: talk mode, voice tests, proactive ----
  const [talkOn, setTalkOn] = useState(false);
  const [laneInfo, setLaneInfo] = useState<LaneInfo | null>(null);
  const [agentBusy, setAgentBusy] = useState(false);
  const [proactiveOn, setProactiveOn] = useState(false);
  const [recording, setRecording] = useState(false);
  const [sttResult, setSttResult] = useState<string>("");
  const [ttsInput, setTtsInput] = useState<string>("Good morning! It is a lovely day to take your tea on the balcony.");
  const [voiceEngine, setVoiceEngine] = useState<string>("—");

  // ---- refs ----
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sourceRef = useRef<MediaSource | null>(null);
  const liveRef = useRef<NyraLive | null>(null);
  const fpsTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sosTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const recorderRef = useRef<{ recorder: MediaRecorder; chunks: Blob[] } | null>(null);
  const agentBusyRef = useRef(false);
  const talkOnRef = useRef(false);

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
    const frames = await src.captureBurst(3, 350);
    frames.forEach((f) => liveRef.current?.sendImage(f));
    logRow("tool", "frames_sent", `captured + streamed ${frames.length} frame(s) into the live session`);
    return frames;
  }, [logRow]);

  const executeToolRef = useRef<((name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) | null>(null);
  if (!executeToolRef.current) {
    executeToolRef.current = createToolExecutor({
      ctx: toolCtx.current,
      verification: verificationRef.current,
      sos: sosRef.current,
      onReadAloud: async () => burstAndSend(),
    });
  }

  // ---- transcript flush at end of each model turn ----
  const flushTurn = useCallback(() => {
    const live = liveRef.current;
    if (!live) return;
    const userText = live.userBuf.trim();
    const nyraText = live.nyraBuf.trim();
    if (userText) {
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
    live.userBuf = "";
    live.nyraBuf = "";
    setPartialUser("");
    setPartialNyra("");
  }, [logRow]);

  // ---------------------------------------------------------------------------
  // MEGA-MIND free lanes: voice pipeline (STT -> /api/agent -> TTS) that works
  // WITHOUT a Live session, plus proactive ticks. Nyra as a person on a call:
  // speak, she listens, she answers in her own voice and speaks first when
  // there is something worth saying.
  // ---------------------------------------------------------------------------

  const addTranscript = useCallback((role: "user" | "nyra", text: string) => {
    setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role, text }]);
  }, []);

  /** Speak a reply: server TTS first (Nyra's "Kore" voice), browser voice as fallback. */
  const speakReply = useCallback(async (text: string): Promise<string> => {
    try {
      const res = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const body = (await res.json()) as { audio?: string; fallback?: string; error?: string };
      if (res.ok && body.audio) {
        setVoiceEngine("gemini-tts (Kore)");
        await new Audio(`data:audio/wav;base64,${body.audio}`).play().catch(() => undefined);
        return "gemini-tts";
      }
      throw new Error(body.error ?? "no audio");
    } catch {
      setVoiceEngine("browser speechSynthesis");
      const synth = window.speechSynthesis;
      if (synth) {
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = /\b(kya|hai|hain|nahi|aap|tum|mujhe|theek)\b/i.test(text) ? "hi-IN" : navigator.language || "en-IN";
        synth.speak(utter);
      }
      return "speechSynthesis";
    }
  }, []);

  /** One full free-lane turn: text -> /api/agent (router -> agent/fast lane) -> optional voice out. */
  const askNyra = useCallback(async (text: string, opts: { speak?: boolean; source?: "voice" | "typed" } = {}) => {
    if (agentBusyRef.current) {
      logRow("system", "agent_busy", "previous turn still in flight — dropped");
      return;
    }
    agentBusyRef.current = true;
    setAgentBusy(true);
    addTranscript("user", opts.source === "typed" ? `${text} (typed)` : `${text} (voice→STT)`);
    try {
      const res = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const body = (await res.json()) as { reply?: string; lane?: string; model?: string; toolsUsed?: string[]; error?: string; livePreferred?: boolean };
      if (!res.ok || !body.reply) {
        logRow("system", "agent_error", body.error ?? `HTTP ${res.status}`);
        addTranscript("nyra", "(technical trouble — check the tool log)");
        return;
      }
      setLaneInfo({ lane: body.lane ?? "?", model: body.model ?? "?", toolsUsed: body.toolsUsed });
      logRow("megamind", "lane_answer", `${body.lane} lane (${body.model})${body.toolsUsed?.length ? ` tools: ${body.toolsUsed.join(", ")}` : ""}${body.livePreferred ? " — LIVE lane preferred for this kind of turn" : ""}`);
      addTranscript("nyra", body.reply);
      if (opts.speak) await speakReply(body.reply);
    } catch (err) {
      logRow("system", "agent_error", err instanceof Error ? err.message : String(err));
    } finally {
      agentBusyRef.current = false;
      setAgentBusy(false);
    }
  }, [addTranscript, logRow, speakReply]);

  // ---- talk mode: continuous browser STT -> mega-mind -> TTS ----
  const stopTalkMode = useCallback(() => {
    talkOnRef.current = false;
    setTalkOn(false);
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    logRow("system", "talk_mode", "talk mode OFF");
  }, [logRow]);

  const startTalkMode = useCallback(() => {
    const SR = getSpeechRecognition();
    if (!SR) {
      logRow("system", "talk_mode", "this browser has no Web Speech API — use the record→STT test below to try voice");
      return;
    }
    const rec = new SR();
    rec.lang = navigator.language || "en-IN";
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i += 1) {
        const r = e.results[i];
        if (!r || !r.isFinal) continue;
        const text = r[0]?.transcript?.trim();
        if (!text) continue;
        void askNyra(text, { speak: true });
      }
    };
    rec.onerror = (e) => logRow("system", "talk_mode_error", e.error ?? "unknown", { hint: "mic permission or network required" });
    rec.onend = () => {
      if (talkOnRef.current) {
        try { rec.start(); } catch { /* restart loop; browser will error if mic lost */ }
      }
    };
    recognitionRef.current = rec;
    talkOnRef.current = true;
    setTalkOn(true);
    rec.start();
    logRow("system", "talk_mode", "talk mode ON: browser STT → mega-mind → TTS (no Live session used)");
  }, [askNyra, logRow]);

  // ---- STT test: record a clip with MediaRecorder -> /api/stt ----
  const recordClip = useCallback(async () => {
    if (recorderRef.current) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        recorderRef.current = null;
        void (async () => {
          const buf = await blob.arrayBuffer();
          let binary = "";
          const bytes = new Uint8Array(buf);
          for (const b of bytes) binary += String.fromCharCode(b);
          const audio = btoa(binary);
          logRow("api", "stt_send", `${(buf.byteLength / 1024).toFixed(0)} KB ${blob.type} -> /api/stt`);
          const res = await fetch("/api/stt", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audio, mimeType: blob.type }),
          });
          const body = (await res.json()) as { text?: string; error?: string };
          setSttResult(body.text ?? `STT failed: ${body.error ?? res.status}`);
          logRow("api", "stt_result", body.text ?? body.error ?? "no text");
        })();
      };
      recorderRef.current = { recorder, chunks };
      setRecording(true);
      recorder.start();
      logRow("api", "stt_recording", "recording — click stop when done");
    } catch (err) {
      setRecording(false);
      logRow("api", "stt_error", err instanceof Error ? err.message : String(err));
    }
  }, [logRow]);

  const stopRecording = useCallback(() => {
    recorderRef.current?.recorder.stop();
  }, []);

  // ---- TTS test: type text -> hear it ----
  const testTts = useCallback(async () => {
    const text = ttsInput.trim();
    if (!text) return;
    const engine = await speakReply(text);
    logRow("api", "tts_test", `spoken via ${engine}: "${text.slice(0, 80)}"`);
  }, [logRow, speakReply, ttsInput]);

  // ---- proactive: Nyra speaks first ----
  useEffect(() => {
    if (!proactiveOn) return;
    const poll = setInterval(async () => {
      if (agentBusyRef.current) return;
      try {
        const res = await fetch("/api/proactive", { method: "POST", cache: "no-store" });
        const body = (await res.json()) as { nudge?: string | null; reason?: string; error?: string };
        if (body.nudge) {
          logRow("megamind", "proactive", body.nudge);
          addTranscript("nyra", `${body.nudge} (proactive)`);
          void speakReply(body.nudge);
        } else if (body.reason && body.reason !== "cooldown") {
          logRow("megamind", "proactive_silence", body.reason);
        }
      } catch {
        /* keep ticking */
      }
    }, 90_000);
    // One early tick so the toggle feels alive.
    void fetch("/api/proactive", { method: "POST", cache: "no-store" }).then((r) => r.json()).then((b: { nudge?: string | null }) => {
      if (b.nudge) {
        addTranscript("nyra", `${b.nudge} (proactive)`);
        void speakReply(b.nudge);
      }
    }).catch(() => undefined);
    return () => clearInterval(poll);
  }, [proactiveOn, addTranscript, logRow, speakReply]);

  // ---- stop talk mode on unmount ----
  useEffect(() => () => { recognitionRef.current?.abort(); }, []);

  // ---- connect / disconnect ----
  const disconnect = useCallback(() => {
    if (fpsTimerRef.current) {
      clearInterval(fpsTimerRef.current);
      fpsTimerRef.current = null;
    }
    if (sosTimerRef.current) {
      clearInterval(sosTimerRef.current);
      sosTimerRef.current = null;
    }
    liveRef.current?.close();
    liveRef.current = null;
    sourceRef.current?.stop();
    sourceRef.current = null;
    setFpsOn(false);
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
        onTurnComplete: () => flushTurn(),
        onAudioOutStart: () => undefined,
        onLatency: (sec) => {
          setLatencyLast(sec);
          setLatencyAvg((prev) => (prev === null ? sec : Math.round((0.3 * sec + 0.7 * prev) * 100) / 100));
        },
        onInterrupted: () => undefined,
        onToolCall: (name, args) => executeToolRef.current?.(name, args) ?? Promise.resolve({ ok: false, error: "executor not ready" }),
        onLog: (source, message, detail) => logRow(source, "live", message, detail),
      });
      liveRef.current = live;
      await live.connect();
      setSessionStart(Date.now());

      // 3) 1 fps video feed
      if (fpsOn) {
        fpsTimerRef.current = setInterval(() => {
          const src = sourceRef.current;
          const f = src?.captureFrame();
          if (f) liveRef.current?.sendImage(f);
        }, 1000);
      }

      // 4) SOS cancel-window ticker
      sosTimerRef.current = setInterval(() => setSosWindow(Boolean(sosRef.current?.cancelOpen())), 1000);
      logRow("system", "harness", "session started: mic 16 kHz PCM -> live, 1 fps video feed active");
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
  }, [connState, fpsOn, flushTurn, logRow]);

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
      if (sosTimerRef.current) clearInterval(sosTimerRef.current);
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

  const toggleFps = () => {
    if (fpsTimerRef.current) {
      clearInterval(fpsTimerRef.current);
      fpsTimerRef.current = null;
      setFpsOn(false);
      logRow("system", "fps_feed", "1 fps video feed stopped");
    } else {
      fpsTimerRef.current = setInterval(() => {
        const f = sourceRef.current?.captureFrame();
        if (f) liveRef.current?.sendImage(f);
      }, 1000);
      setFpsOn(true);
      logRow("system", "fps_feed", "1 fps video feed started");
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
      live.sendUserText(text);
      setTranscript((prev) => [...prev, { id: nextRowId(), ts: new Date().toISOString(), role: "user", text: `${text} (typed)` }]);
      setTextInput("");
    } else {
      // No Live session? The mega-mind still works: router -> agent/fast lane.
      setTextInput("");
      void askNyra(text, { source: "typed" });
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
        Mega-mind: Gemini Live for camera/surroundings · free-tier lanes (flash-lite + flash agent) for everything else ·
        STT/TTS voice pipeline works without Live. Voice round-trip target &lt; 2 s.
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
        <span className={`chip ${talkOn ? "ok" : ""}`}>MEGA-MIND LANE <b>{laneInfo ? `${laneInfo.lane} · ${laneInfo.model}` : "—"}</b>{agentBusy ? " · thinking…" : talkOn ? " · talk mode" : ""}</span>
        <span className="chip">VOICE OUT <b>{voiceEngine}</b></span>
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
                <span className="video-tag">1 fps → live session</span>
              </div>
              <div className="btnrow" style={{ marginTop: 8 }}>
                <button onClick={captureOne}>Capture frame</button>
                <button className={fpsOn ? "primary" : ""} onClick={toggleFps}>1 fps feed: {fpsOn ? "ON" : "OFF"}</button>
              </div>
              <p className="note">Frames stream into the Live session (native video understanding). Nyra announces before any capture.</p>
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
            <h2>Voice + talk mode (free lanes — no Live session needed)</h2>
            <div className="body">
              <p className="note">
                Nyra as a person on a call: speak (browser STT) → the mega-mind router picks the fast lane (free, generic
                questions) or the agent lane (tools + internet) → she answers aloud in her own voice. Gemini Live stays
                reserved for camera/surroundings turns — it is hard-capped (5 RPM / 65K TPM / 20 sessions/day).
              </p>
              <div className="btnrow" style={{ marginBottom: 8 }}>
                {talkOn ? (
                  <button className="danger" onClick={stopTalkMode}>Stop talk mode</button>
                ) : (
                  <button className="primary" onClick={startTalkMode}>Start talk mode (STT → mega-mind → TTS)</button>
                )}
                <button
                  className={proactiveOn ? "warnbtn" : ""}
                  onClick={() => {
                    setProactiveOn((p) => !p);
                    logRow("megamind", "proactive_toggle", proactiveOn ? "Nyra speaks first: OFF" : "Nyra speaks first: ON (tick every 90 s)");
                  }}
                >
                  Nyra speaks first: {proactiveOn ? "ON" : "OFF"}
                </button>
              </div>

              <h3 style={{ margin: "8px 0 4px", fontSize: 13 }}>Voice-to-text test (server STT route)</h3>
              <div className="btnrow">
                {recording ? (
                  <button className="warnbtn" onClick={stopRecording}>Stop recording &amp; transcribe</button>
                ) : (
                  <button onClick={() => void recordClip()}>Record clip → /api/stt</button>
                )}
              </div>
              {sttResult && <div className="note" style={{ marginTop: 6 }}>STT: “{sttResult}”</div>}

              <h3 style={{ margin: "10px 0 4px", fontSize: 13 }}>Text-to-voice test (server TTS route)</h3>
              <div className="btnrow">
                <input
                  type="text"
                  placeholder="Type anything for Nyra to say aloud…"
                  value={ttsInput}
                  onChange={(e) => setTtsInput(e.target.value)}
                />
                <button onClick={() => void testTts()}>Say it (Kore voice)</button>
              </div>
              <p className="note" style={{ marginTop: 6 }}>
                Server route: gemini-2.5-flash-preview-tts → WAV. If the TTS model is not enabled on your key, it falls
                back to the browser&apos;s built-in speechSynthesis automatically (shown in the VOICE OUT chip).
              </p>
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
