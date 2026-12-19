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
import { LIVE_MODEL, SESSION_API_VERSION, NYRA_SYSTEM_INSTRUCTION, toolDeclarations } from "./prompts";
import { PCMPlayer } from "./playback";

export type ConnState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export interface SessionInfo {
  token: string;
  model: string;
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
  const name = (process.env.NEXT_PUBLIC_VISION_RESOLUTION ?? "MEDIA_RESOLUTION_MEDIUM") as keyof typeof MediaResolution;
  return MediaResolution[name] ?? MediaResolution.MEDIA_RESOLUTION_MEDIUM;
}

export class NyraLive {
  private session: Session | null = null;
  private player = new PCMPlayer();
  private handlers: LiveHandlers;
  private closedByUs = false;
  private resumptionHandle: string | null = null;
  private reconnectAttempts = 0;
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
    try {
      let token = info;
      if (!token) {
        const res = await fetch("/api/session", { cache: "no-store" });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `session mint failed (${res.status})`);
        }
        token = (await res.json()) as SessionInfo;
      }

      const ai = new GoogleGenAI({
        apiKey: token.token,
        httpOptions: { apiVersion: SESSION_API_VERSION },
      });
      let cfg: LiveConnectConfig = this.baseConfig(this.resumptionHandle);
      let session: Session;
      try {
        session = await ai.live.connect({ model: token.model, config: cfg, callbacks: this.callbacks(token) });
      } catch (err) {
        // proactivity (or another newer field) may be rejected by the model or
        // API version — fall back to the conservative config rather than dying.
        const msg = err instanceof Error ? err.message : String(err);
        if (!cfg.proactivity) throw err;
        this.handlers.onLog("system", `connect with proactivity rejected (${msg}) — retrying without it`);
        cfg = { ...cfg, proactivity: undefined };
        session = await ai.live.connect({ model: token.model, config: cfg, callbacks: this.callbacks(token) });
      }
      this.session = session;
      this.reconnectAttempts = 0;
      this.handlers.onConnState("connected");
      this.handlers.onLog("system", `live session open (model ${token.model}${cfg.proactivity ? ", proactive eyes on" : ""})`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.handlers.onConnState("error", message);
      this.handlers.onLog("system", `connect failed: ${message}`);
    }
  }

  /** Wire callbacks for a session; kept separate so the connect fallback can retry. */
  private callbacks(token: SessionInfo) {
    return {
      onmessage: (msg: LiveServerMessage) => this.handleMessage(msg),
      onerror: (e: ErrorEvent) => {
        this.handlers.onLog("system", `live error: ${e.message}`);
      },
      onclose: (e: CloseEvent) => {
        if (this.closedByUs) return;
        this.handlers.onConnState("reconnecting", `closed (${e.code})`);
        this.handlers.onLog("system", `live session closed (code ${e.code}) — reconnecting`);
        void this.scheduleReconnect();
      },
    };
  }

  private async scheduleReconnect(): Promise<void> {
    this.reconnectAttempts += 1;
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
