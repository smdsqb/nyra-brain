/**
 * lib/live-client.ts — browser-side Gemini Live session wrapper.
 *
 * Connects DIRECTLY from the browser to the Live endpoint using the ephemeral
 * token minted by /api/session (the server-held GEMINI_API_KEY never reaches
 * this bundle). Handles: audio in/out, 1 fps video, transcriptions, function
 * calling, barge-in interruption, voice round-trip latency measurement, and
 * transparent reconnection across session limits via session resumption.
 */

import { GoogleGenAI, MediaResolution, Modality, Type, FunctionResponseScheduling, type Session, type LiveServerMessage, type LiveConnectConfig } from "@google/genai";
import { LIVE_CANDIDATES, SESSION_API_VERSION, NYRA_SYSTEM_INSTRUCTION, toolDeclarations } from "./prompts";
import { PCMPlayer } from "./playback";

export type ConnState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export interface SessionInfo {
  token: string;
  model: string;
  /** Discovered Live-capable ladder (best-first) from /api/session. */
  candidates?: string[];
}

export interface LiveHandlers {
  onConnState: (state: ConnState, detail?: string) => void;
  /** Partial user speech transcription (accumulated per turn by the caller). */
  onUserTranscriptDelta: (text: string) => void;
  /** Partial Nyra speech transcription. */
  onNyraTranscriptDelta: (text: string) => void;
  /** A model turn ended cleanly. */
  onTurnComplete: () => void;
  /** Nyra started speaking (first audio byte of the turn). */
  onAudioOutStart: () => void;
  /** Measured voice round-trip: end of user speech -> first audio byte, seconds. */
  onLatency: (seconds: number) => void;
  /** Model was interrupted by the user (stop playback immediately). */
  onInterrupted: () => void;
  /** Execute a tool call and return the response payload. */
  onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onLog: (source: string, message: string, detail?: Record<string, unknown>) => void;
}

const IMMEDIATE_SPEAK_TOOLS = new Set(["sos_fall"]);

function visionMediaResolution(): MediaResolution {
  // LOW default: 2 fps LOW (~33K TPM) fits EVERY ladder model's budget — the
  // 65K TPM of the GA Live models included. Detail comes from the watchman's
  // full-resolution bursts (2 s cadence), not the presence feed.
  const name = (process.env.NEXT_PUBLIC_VISION_RESOLUTION ?? "MEDIA_RESOLUTION_LOW") as keyof typeof MediaResolution;
  return MediaResolution[name] ?? MediaResolution.MEDIA_RESOLUTION_LOW;
}

export class NyraLive {
  private session: Session | null = null;
  private player = new PCMPlayer();
  private handlers: LiveHandlers;
  private closedByUs = false;
  private resumptionHandle: string | null = null;
  private reconnectAttempts = 0;
  /** True once THIS session finished the setup handshake (bidiSetupComplete). */
  private setupComplete = false;
  /** When the current session completed setup — early drops mark the model unstable. */
  private setupCompletedAt = 0;
  /** Live models that dropped too soon, with cooldown expiry timestamps. */
  private modelCooldowns = new Map<string, number>();
  private lastAudioInAt = 0;
  private pendingLatency = false;
  private gotAudioThisTurn = false;
  /** User transcript buffer for the current turn. */
  userBuf = "";
  /** Nyra transcript buffer for the current turn. */
  nyraBuf = "";

  constructor(handlers: LiveHandlers) {
    this.handlers = handlers;
  }

  /** Config mirrored with /api/session's locked constraints (plus resumption handle). */
  private baseConfig(resumptionHandle: string | null): LiveConnectConfig {
    return {
      responseModalities: [Modality.AUDIO],
      systemInstruction: NYRA_SYSTEM_INSTRUCTION,
      // Video understanding quality: env-driven. Free tier sustains 1 fps
      // MEDIUM (~34K of the 65K TPM budget); with billing on, set
      // NEXT_PUBLIC_VISION_RESOLUTION=MEDIA_RESOLUTION_HIGH and 4 fps.
      mediaResolution: visionMediaResolution(),
      // NATIVE proactivity: she may speak up on her own about what she SEES
      // (a wave, a thumbs-up) and may stay silent when nothing is needed —
      // no scripted cues, the model itself decides. If the backend rejects
      // the config, connect() retries once without it.
      proactivity: { proactiveAudio: true, proactiveVideo: true },
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: toolDeclarations(Type),
      temperature: 0.8,
      sessionResumption: resumptionHandle ? { handle: resumptionHandle } : {},
    };
  }

  async connect(info?: SessionInfo): Promise<void> {
    this.closedByUs = false;
    this.handlers.onConnState("connecting");
    // LIVE MODEL LADDER: walk the DISCOVERED candidates top-down (GA
    // gemini-4-live first, 3.8-live, legacy native-audio, live-1 last). A
    // model that fails to mint or open — 429, unknown ID, unsupported config
    // — just moves us down the list, so Nyra is never voiceless. Proactivity
    // gets one retry without itself before giving up on that model.
    try {
      // First mint carries the DISCOVERED ladder (models.list on the server
      // filters to bidiGenerateContent-capable models that really exist on
      // this key — guessed IDs produced the "not found" storm the user hit).
      let carriedToken: SessionInfo | null = info ?? null;
      let candidates: string[] = info ? [info.model] : LIVE_CANDIDATES;
      let ladderSource = "env";
      if (!carriedToken) {
        try {
          carriedToken = await this.mintSession();
          if (carriedToken.candidates?.length) candidates = carriedToken.candidates;
        } catch (err) {
          this.handlers.onLog("system", `primary mint failed (${err instanceof Error ? err.message : String(err)}) — walking the env ladder`);
        }
      }
      this.handlers.onLog("system", `live ladder: ${candidates.join(" → ")}`);
      let lastError = "";
      const anyHealthy = candidates.some((m) => (this.modelCooldowns.get(m) ?? 0) < Date.now());
      for (const model of candidates) {
        if ((this.modelCooldowns.get(model) ?? 0) >= Date.now() && anyHealthy) {
          this.handlers.onLog("system", `skipping ${model} — dropped too soon recently`);
          continue;
        }
        let token = carriedToken;
        carriedToken = null;
        if (!token) {
          try {
            token = await this.mintSession(model);
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
            this.handlers.onLog("system", `live candidate ${model} mint failed: ${lastError}`);
            continue;
          }
        }
        try {
          await this.openSession(token, true);
          return;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          // Retry without proactivity ONLY when the config itself was blamed;
          // a model-level failure ("not found"/"not supported") moves on at
          // once instead of wasting a second attempt on the same dead model.
          if (this.isConfigLevelError(lastError)) {
            this.handlers.onLog("system", `connect with proactivity rejected on ${model} (${lastError}) — retrying without it`);
            try {
              await this.openSession(token, false);
              return;
            } catch (err2) {
              lastError = err2 instanceof Error ? err2.message : String(err2);
            }
          }
          this.handlers.onLog("system", `live candidate ${model} failed: ${lastError}`);
        }
      }
      throw new Error(lastError || "no Live model in the ladder could be opened");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.handlers.onConnState("error", message);
      this.handlers.onLog("system", `connect failed: ${message}`);
    }
  }

  private async mintSession(model?: string): Promise<SessionInfo> {
    const res = await fetch(`/api/session${model ? `?model=${encodeURIComponent(model)}` : ""}`, { cache: "no-store" });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `session mint failed (${res.status})`);
    }
    return (await res.json()) as SessionInfo;
  }

  private isConfigLevelError(message: string): boolean {
    if (/not found|not supported|permission|denied|malformed/i.test(message)) return false;
    return /proactiv|invalid|unsupported|unknown name/i.test(message);
  }

  private async openSession(token: SessionInfo, withProactivity: boolean): Promise<void> {
    const ai = new GoogleGenAI({
      apiKey: token.token,
      httpOptions: { apiVersion: SESSION_API_VERSION },
    });
    const cfg: LiveConnectConfig = this.baseConfig(this.resumptionHandle);
    if (!withProactivity) cfg.proactivity = undefined;
    this.setupComplete = false; // a session that never finishes setup must NOT trigger reconnects
    this.session = await ai.live.connect({ model: token.model, config: cfg, callbacks: this.callbacks(token) });
    this.reconnectAttempts = 0;
    this.handlers.onConnState("connected");
    this.handlers.onLog("system", `live session open (model ${token.model}${cfg.proactivity ? ", proactive eyes on" : ""})`);
  }

  /** Wire callbacks for a session; kept separate so the connect fallback can retry. */
  private callbacks(token: SessionInfo) {
    return {
      onmessage: (msg: LiveServerMessage) => this.handleMessage(msg),
      onerror: (e: ErrorEvent) => {
        this.handlers.onLog("system", `live error: ${e.message}`);
      },
      onclose: (e: CloseEvent) => {
        if (this.closedByUs || !this.setupComplete) {
          // Never reconnect for a session that never finished setup — the
          // connect() ladder owns those failures. (This was the reconnect
          // storm: each dead candidate fired onclose and scheduled another
          // reconnect, attempts piling into the dozens.)
          return;
        }
        this.setupComplete = false;
        // A session that died within 90 s of setup marks its MODEL unstable
        // (the dashboard showed 31 churned sessions on one model). Cool it 5
        // minutes so reconnects walk DOWN the ladder instead of bouncing on
        // the same flaky model forever.
        const livedFor = Date.now() - this.setupCompletedAt;
        if (livedFor < 90_000) {
          this.modelCooldowns.set(token.model, Date.now() + 5 * 60_000);
          this.handlers.onLog("system", `${token.model} dropped after ${Math.round(livedFor / 1000)}s — cooling it 5 min, ladder will prefer a steadier model`);
        }
        this.handlers.onConnState("reconnecting", `closed (${e.code})`);
        this.handlers.onLog("system", `live session closed (code ${e.code}) — reconnecting`);
        void this.scheduleReconnect();
      },
    };
  }

  private async scheduleReconnect(): Promise<void> {
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > 6) {
      // Cap the storm: after six real drops, stop and hand control back.
      this.reconnectAttempts = 0;
      this.handlers.onConnState("error", "connection dropped repeatedly");
      this.handlers.onLog("system", "connection dropped repeatedly — press Connect to try again (the ladder will pick the healthiest model)");
      return;
    }
    const delay = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 8000);
    this.handlers.onLog("system", `reconnect attempt ${this.reconnectAttempts} in ${delay} ms`);
    await new Promise((r) => setTimeout(r, delay));
    if (this.closedByUs) return;
    // New token for a new connection (resuming does not consume a use, but a
    // fresh token after expiry keeps things simple and still works).
    this.resumptionHandle = this.resumptionHandle; // kept from updates
    await this.connect();
  }

  private handleMessage(msg: LiveServerMessage): void {
    if (msg.setupComplete) {
      this.setupComplete = true;
      this.setupCompletedAt = Date.now();
      this.reconnectAttempts = 0; // a healthy handshake resets the drop counter
    }
    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }

    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) {
        this.player.drain();
        this.handlers.onInterrupted();
        this.handlers.onLog("system", "user interrupted — playback drained");
      }
      if (sc.inputTranscription?.text) {
        this.userBuf += sc.inputTranscription.text;
        this.handlers.onUserTranscriptDelta(sc.inputTranscription.text);
      }
      if (sc.outputTranscription?.text) {
        this.nyraBuf += sc.outputTranscription.text;
        this.handlers.onNyraTranscriptDelta(sc.outputTranscription.text);
      }
      const parts = sc.modelTurn?.parts ?? [];
      for (const part of parts) {
        const inline = part.inlineData;
        if (inline?.data && inline.mimeType?.startsWith("audio/")) {
          if (!this.gotAudioThisTurn) {
            this.gotAudioThisTurn = true;
            this.handlers.onAudioOutStart();
            if (this.pendingLatency) {
              const delta = (Date.now() - this.lastAudioInAt) / 1000;
              if (delta > 0 && delta < 60) this.handlers.onLatency(Math.round(delta * 100) / 100);
              this.pendingLatency = false;
            }
          }
          this.player.play(inline.data);
        }
      }
      if (sc.turnComplete) {
        this.gotAudioThisTurn = false;
        this.handlers.onTurnComplete();
      }
    }

    if (msg.toolCall?.functionCalls?.length) {
      void this.handleToolCalls(msg.toolCall.functionCalls);
    }
  }

  private async handleToolCalls(
    calls: { id?: string; name?: string; args?: Record<string, unknown> }[],
  ): Promise<void> {
    for (const fc of calls) {
      const name = fc.name ?? "";
      const id = fc.id ?? "";
      const args = fc.args ?? {};
      this.handlers.onLog("tool", `function_call ${name}`, args);
      let response: Record<string, unknown>;
      try {
        response = await this.handlers.onToolCall(name, args);
      } catch (err) {
        response = { ok: false, error: err instanceof Error ? err.message : String(err) };
        this.handlers.onLog("tool", `function ${name} threw: ${response.error}`);
      }
      if (!this.session) return;
      this.session.sendToolResponse({
        functionResponses: [
          {
            id,
            name,
            response,
            ...(IMMEDIATE_SPEAK_TOOLS.has(name)
              ? { scheduling: FunctionResponseScheduling.INTERRUPT }
              : {}),
          },
        ],
      });
      this.handlers.onLog("tool", `function_response ${name}`, response);
    }
  }

  sendAudioChunk(base64Pcm: string): void {
    if (!this.session) return;
    this.lastAudioInAt = Date.now();
    this.pendingLatency = true;
    this.session.sendRealtimeInput({ audio: { data: base64Pcm, mimeType: "audio/pcm;rate=16000" } });
  }

  sendImage(base64Jpeg: string): void {
    if (!this.session) return;
    this.session.sendRealtimeInput({ video: { data: base64Jpeg, mimeType: "image/jpeg" } });
  }

  /** Inject an operator directive (role user, tagged [nyra-system]). */
  sendDirective(text: string): void {
    if (!this.session) return;
    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text: `[nyra-system] ${text}` }] }],
      turnComplete: true,
    });
  }

  /** Inject plain user text as if spoken. */
  sendUserText(text: string): void {
    if (!this.session) return;
    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete: true,
    });
  }

  close(): void {
    this.closedByUs = true;
    this.player.dispose();
    if (this.session) {
      try {
        this.session.close();
      } catch {
        /* already closed */
      }
      this.session = null;
    }
    this.handlers.onConnState("disconnected");
  }

  isLive(): boolean {
    return this.session !== null;
  }

  queuedAudioSeconds(): number {
    return this.player.queuedSeconds();
  }
}
