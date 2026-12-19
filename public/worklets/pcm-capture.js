/**
 * public/worklets/pcm-capture.js — AudioWorklet processor for the mic input.
 * Accumulates float samples into ~100 ms chunks (1600 samples @ 16 kHz),
 * converts to Int16 little-endian PCM, posts the buffer + RMS level to the
 * main thread. Kept tiny and allocation-free on the hot path.
 */
class PCMCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(1600);
    this.filled = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (input && input[0]) {
      const ch = input[0];
      for (let i = 0; i < ch.length; i += 1) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        this.chunk[this.filled] = s;
        this.filled += 1;
        if (this.filled === 1600) {
          const pcm = new Int16Array(1600);
          let sum = 0;
          for (let j = 0; j < 1600; j += 1) {
            pcm[j] = Math.max(-32768, Math.min(32767, Math.round(this.chunk[j] * 32767)));
            sum += Math.abs(this.chunk[j]);
          }
          this.port.postMessage({ pcm: pcm.buffer, level: sum / 1600 }, [pcm.buffer]);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("pcm-capture", PCMCaptureProcessor);
