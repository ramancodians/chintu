/** Minimal PCM WAV helpers: parse a 16-bit mono WAV, resample, and write a new one. */

export interface Pcm16 {
  sampleRate: number;
  samples: Int16Array;
}

export function parseWav(buffer: Buffer): Pcm16 {
  if (
    buffer.length < 44 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  )
    throw new Error('Not a WAV file');
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let format = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    let size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bits = buffer.readUInt16LE(body + 14);
    } else if (id === 'data') {
      if (format !== 1 || bits !== 16) throw new Error('Only 16-bit PCM WAV is supported');
      // Streamed WAVs may carry a 0 / 0xFFFFFFFF size: take the rest of the buffer.
      if (size === 0 || body + size > buffer.length) size = buffer.length - body;
      const frames = Math.floor(size / 2 / Math.max(1, channels));
      const samples = new Int16Array(frames);
      for (let i = 0; i < frames; i++) samples[i] = buffer.readInt16LE(body + i * 2 * channels); // first channel
      return { sampleRate, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

/**
 * Resample with a windowed-sinc low-pass (anti-aliasing for downsampling). Good enough for speech prompts.
 */
export function resample(input: Pcm16, targetRate: number): Pcm16 {
  if (input.sampleRate === targetRate) return input;
  const ratio = input.sampleRate / targetRate;
  const cutoff = Math.min(1, targetRate / input.sampleRate) * 0.95;
  const taps = 16;
  const length = Math.floor(input.samples.length / ratio);
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const center = i * ratio;
    const start = Math.ceil(center - taps);
    let sum = 0;
    let weight = 0;
    for (let j = start; j <= center + taps; j++) {
      if (j < 0 || j >= input.samples.length) continue;
      const x = j - center;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
      const window = 0.5 + 0.5 * Math.cos((Math.PI * x) / (taps + 1));
      const w = sinc * window;
      sum += input.samples[j]! * w;
      weight += w;
    }
    const value = weight ? sum / weight : 0;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
  }
  return { sampleRate: targetRate, samples: out };
}

export function encodeWav(pcm: Pcm16): Buffer {
  const dataBytes = pcm.samples.length * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(pcm.sampleRate, 24);
  buffer.writeUInt32LE(pcm.sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < pcm.samples.length; i++) buffer.writeInt16LE(pcm.samples[i]!, 44 + i * 2);
  return buffer;
}

export const durationMs = (pcm: Pcm16) => Math.round((pcm.samples.length / pcm.sampleRate) * 1000);
