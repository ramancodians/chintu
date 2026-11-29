const G711_BIAS = 132;

function decodeMuLaw(value: number): number {
  const code = ~value & 0xff;
  const magnitude = (((code & 0x0f) << 3) + G711_BIAS) << ((code >> 4) & 7);
  return code & 0x80 ? G711_BIAS - magnitude : magnitude - G711_BIAS;
}

function encodeMuLaw(sample: number): number {
  const magnitude = Math.min(32_635, Math.abs(sample)) + G711_BIAS;
  const exponent = Math.floor(Math.log2(magnitude)) - 7;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~((sample < 0 ? 0x80 : 0) | (exponent << 4) | mantissa) & 0xff;
}

/** Convert already resampled 8 kHz PCM to the raw G.711 μ-law Plivo expects. */
export function phonePcmToMuLaw(samples: Int16Array): Buffer {
  const audio = Buffer.allocUnsafe(samples.length);
  for (let i = 0; i < samples.length; i++) audio[i] = encodeMuLaw(samples[i]!);
  return audio;
}

/** Plivo G.711 μ-law at 8 kHz to little-endian Gemini PCM at 16 kHz. */
export function callerAudioToPcm(input: Uint8Array): Buffer {
  const pcm = Buffer.allocUnsafe(input.length * 4);
  for (let i = 0; i < input.length; i++) {
    const sample = decodeMuLaw(input[i]!);
    const next = i + 1 < input.length ? decodeMuLaw(input[i + 1]!) : sample;
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(Math.round((sample + next) / 2), i * 4 + 2);
  }
  return pcm;
}

/** Gemini little-endian PCM at 24 kHz to Plivo G.711 μ-law at 8 kHz. */
export function createAssistantAudioEncoder() {
  let sum = 0;
  let samples = 0;
  return {
    encode(pcm: Buffer): Buffer {
      const audio = Buffer.allocUnsafe(Math.floor((samples + Math.floor(pcm.length / 2)) / 3));
      let index = 0;
      for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
        sum += pcm.readInt16LE(offset);
        if (++samples === 3) {
          audio[index++] = encodeMuLaw(Math.round(sum / 3));
          sum = samples = 0;
        }
      }
      return audio;
    },
    reset() {
      sum = samples = 0;
    },
  };
}
