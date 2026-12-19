/**
 * lib/sources.ts — DEVICE CONTRACT: media source abstraction.
 *
 * Today: LaptopSource — laptop webcam + microphone via getUserMedia, 16 kHz
 * 16-bit PCM through an AudioWorklet, 1 fps JPEG frames from a <video> element.
 *
 * Tomorrow: DeviceSource — same interface, fed by the ESP32-S3 glasses
 * (camera frames + mic PCM arriving over its own transport). Swap it in here
 * and the brain (live-client, tools, verification flow) does not change.
 */

export interface MediaSourceCallbacks {
  /** ~100 ms chunks of 16 kHz mono PCM, base64-encoded, ready for the Live session. */
  onAudioChunk: (base64Pcm: string) => void;
  /** Mic RMS level 0..1, per chunk. */
  onLevel: (level: number) => void;
}

export interface MediaSource {
  /** Acquire camera + mic and start producing audio chunks. */
  start(callbacks: MediaSourceCallbacks): Promise<void>;
  /** One full-resolution frame (base64 JPEG) — e.g. for a verification burst. */
  captureFrame(maxWidth?: number): string | null;
  /** Burst capture for label parsing / SOS evidence. */
  captureBurst(count: number, intervalMs?: number): Promise<string[]>;
  /** Mute the mic stream without releasing the track. */
  setMuted(muted: boolean): void;
  isRunning(): boolean;
  /** Attach the preview <video> element. */
  attachVideo(el: HTMLVideoElement | null): void;
  /** Stop everything and release tracks/contexts. Must be idempotent. */
  stop(): void;
}

const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz

export class LaptopSource implements MediaSource {
  private videoTrack: MediaStreamTrack | null = null;
  private audioTrack: MediaStreamTrack | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private stream: MediaStream | null = null;
  private running = false;
  private muted = false;
  private callbacks: MediaSourceCallbacks | null = null;

  async start(callbacks: MediaSourceCallbacks): Promise<void> {
    if (this.running) return;
    this.callbacks = callbacks;
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.videoTrack = this.stream.getVideoTracks()[0] ?? null;
    this.audioTrack = this.stream.getAudioTracks()[0] ?? null;

    if (this.videoEl && this.videoTrack) {
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play().catch(() => undefined);
    }

    // AudioWorklet: resample to 16 kHz inside the context, emit Int16 PCM chunks.
    const ctx = new AudioContext({ sampleRate: 16000 });
    this.audioCtx = ctx;
    await ctx.audioWorklet.addModule("/worklets/pcm-capture.js");
    const node = new AudioWorkletNode(ctx, "pcm-capture");
    this.workletNode = node;
    node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => {
      if (!this.running || !this.callbacks) return;
      const { pcm, level } = e.data;
      if (!this.muted) {
        this.callbacks.onAudioChunk(arrayBufferToBase64(pcm));
      }
      this.callbacks.onLevel(level);
    };
    const src = ctx.createMediaStreamSource(this.stream);
    src.connect(node);
    // Do NOT connect the worklet to ctx.destination — mic must not loop to speakers.

    this.running = true;
  }

  /** Grab a JPEG frame. `maxWidth` downscales the stream feed (the burst stays full-res). */
  captureFrame(maxWidth?: number): string | null {
    if (!this.videoEl || !this.videoTrack) return null;
    const w = this.videoEl.videoWidth;
    const h = this.videoEl.videoHeight;
    if (!w || !h) return null;
    const scale = maxWidth && w > maxWidth ? maxWidth / w : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const cctx = canvas.getContext("2d");
    if (!cctx) return null;
    cctx.drawImage(this.videoEl, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.8).split(",")[1] ?? null;
  }

  async captureBurst(count: number, intervalMs = 350): Promise<string[]> {
    const frames: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const f = this.captureFrame();
      if (f) frames.push(f);
      if (i < count - 1) await sleep(intervalMs);
    }
    return frames;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.audioTrack) this.audioTrack.enabled = !muted;
  }  isRunning(): boolean {
    return this.running;
  }

  attachVideo(el: HTMLVideoElement | null): void {
    this.videoEl = el;
    if (el && this.stream) {
      el.srcObject = this.stream;
      void el.play().catch(() => undefined);
    }
  }

  stop(): void {
    this.running = false;
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.audioCtx && this.audioCtx.state !== "closed") {
      void this.audioCtx.close().catch(() => undefined);
    }
    this.audioCtx = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.videoTrack = null;
    this.audioTrack = null;
    if (this.videoEl) this.videoEl.srcObject = null;
  }
}

/**
 * Future ESP32-S3 glasses source. Same contract as LaptopSource; frames and
 * PCM arrive from the device transport instead of getUserMedia.
 */
export class DeviceSource implements MediaSource {
  private running = false;

  async start(): Promise<void> {
    this.running = true;
    throw new Error(
      "DeviceSource is the stub for the future ESP32-S3 glasses. Swap it in lib/sources.ts once the device transport lands — the brain stays unchanged.",
    );
  }

  captureFrame(): string | null {
    return null;
  }

  async captureBurst(): Promise<string[]> {
    return [];
  }

  setMuted(): void {
    /* device-side */
  }

  isRunning(): boolean {
    return this.running;
  }

  attachVideo(): void {
    /* device has no local <video> preview */
  }

  stop(): void {
    this.running = false;
  }
}

export function createSource(kind: "laptop" | "device"): MediaSource {
  return kind === "device" ? new DeviceSource() : new LaptopSource();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}
