/**
 * lib/playback.ts — 24 kHz PCM playback of Nyra's voice, with instant drain on
 * interruptions (barge-in). Input chunks are base64 little-endian 16-bit PCM
 * as produced by the Live API.
 */

const OUT_RATE = 24000;

export class PCMPlayer {
  private ctx: AudioContext | null = null;
  private scheduledUntil = 0;
  private sources = new Set<AudioBufferSourceNode>();

  private ensureCtx(): AudioContext {
    if (!this.ctx || this.ctx.state === "closed") {
      this.ctx = new AudioContext({ sampleRate: OUT_RATE });
      this.scheduledUntil = 0;
    }
    if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => undefined);
    return this.ctx;
  }

  /** Queue a base64 PCM chunk for gapless playback. */
  play(base64Pcm: string): void {
    const ctx = this.ensureCtx();
    const bytes = base64ToBytes(base64Pcm);
    const sampleCount = Math.floor(bytes.length / 2);
    if (sampleCount === 0) return;
    const view = new DataView(bytes.buffer);
    const buffer = ctx.createBuffer(1, sampleCount, OUT_RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i += 1) {
      data[i] = view.getInt16(i * 2, true) / 32768;
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (this.scheduledUntil < now + 0.02) this.scheduledUntil = now + 0.02;
    src.start(this.scheduledUntil);
    this.scheduledUntil += buffer.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }

  /** Seconds of audio still queued. */
  queuedSeconds(): number {
    if (!this.ctx || this.ctx.state === "closed") return 0;
    return Math.max(0, this.scheduledUntil - this.ctx.currentTime);
  }

  /** Stop playback immediately (model interruption / barge-in). */
  drain(): void {
    this.sources.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    });
    this.sources.clear();
    if (this.ctx && this.ctx.state !== "closed") this.scheduledUntil = this.ctx.currentTime + 0.02;
  }

  dispose(): void {
    this.drain();
    if (this.ctx && this.ctx.state !== "closed") void this.ctx.close().catch(() => undefined);
    this.ctx = null;
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
