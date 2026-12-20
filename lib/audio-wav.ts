/**
 * lib/audio-wav.ts — wrap raw PCM (s16le, e.g. the 24 kHz output of
 * gemini-2.5-flash-preview-tts) into a WAV container so the browser can play
 * it with a plain <audio> element or AudioContext.decodeAudioData.
 */

/** Base64 PCM s16le at `sampleRate` -> base64 audio/wav. */
export function pcmToWavBase64(pcmBase64: string, sampleRate: number, numChannels = 1): string {
  const pcm = Buffer.from(pcmBase64, "base64");
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString("base64");
}
