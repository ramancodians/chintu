import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ChintuLanguage } from '../../../shared/locales';
import { encodeWav } from '../audio-maker/wav';
import type { SpeakReceptionText } from './reception-conversation';

const lifetimeMs = 45_000;
const capacity = 64;
const maxPending = 8;

interface GreetingClip {
  callId: string;
  expires: number;
  audio?: Buffer;
  ready: Promise<string | undefined>;
}

export function createReceptionOpeningAudio(
  publicBaseUrl: string,
  signingKey: string,
  speak: SpeakReceptionText,
) {
  const clips = new Map<string, GreetingClip>();
  const shutdown = new AbortController();
  let pending = 0;

  function signature(nonce: string, expires: number) {
    return createHmac('sha256', signingKey)
      .update('chintu-reception-opening-audio\n' + expires + '\n' + nonce)
      .digest();
  }

  return {
    async issue(callId: string, text: string, language: ChintuLanguage) {
      if (shutdown.signal.aborted) return;
      const now = Date.now();
      for (const [nonce, clip] of clips) {
        if (clip.expires <= now) clips.delete(nonce);
        else if (clip.callId === callId) return clip.ready;
      }
      if (pending >= maxPending || clips.size >= capacity) return;
      const nonce = randomBytes(18).toString('base64url');
      const expires = now + lifetimeMs;
      const token = nonce + '.' + signature(nonce, expires).toString('base64url');
      const url = new URL('/api/calls/ivr/reception-greeting/' + token, publicBaseUrl);
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(5_000)]);
      pending++;
      const ready = Promise.resolve()
        .then(async () => {
          const samples = await speak(text, signal, language);
          signal.throwIfAborted();
          const clip = clips.get(nonce);
          if (!clip || !samples.length || samples.length > 8_000 * 12) return;
          clip.audio = encodeWav({ sampleRate: 8_000, samples });
          return url.toString();
        })
        .catch(() => undefined)
        .finally(() => {
          pending--;
          if (!clips.get(nonce)?.audio) clips.delete(nonce);
        });
      clips.set(nonce, { callId, expires, ready });
      return ready;
    },
    read(token: string) {
      const parts = /^([A-Za-z\d_-]{24})\.([A-Za-z\d_-]{43})$/.exec(token);
      if (!parts) return;
      const nonce = parts[1]!;
      const encoded = parts[2]!;
      const clip = clips.get(nonce);
      if (!clip || clip.expires <= Date.now()) return;
      const received = Buffer.from(encoded, 'base64url');
      if (received.length !== 32 || !timingSafeEqual(received, signature(nonce, clip.expires))) return;
      return clip.audio;
    },
    close() {
      shutdown.abort();
      clips.clear();
    },
  };
}
