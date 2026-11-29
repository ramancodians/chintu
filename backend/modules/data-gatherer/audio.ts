/**
 * Ephemeral call audio for Data Gatherer calls (same idea as calling/reception-opening-audio.ts): each spoken line is
 * synthesised with Gemini TTS (audio-maker, injected) into a WAV kept in memory for a few minutes under an unguessable
 * token, and Plivo <Play>s it from GET /api/calls/gatherer-audio/:token. Nothing is written to the owner's audio-maker
 * clip library (which has a per-business limit and holds the business's own IVR prompts).
 */
import { randomBytes } from 'node:crypto';
import { Router } from 'express';

const LIFETIME_MS = 10 * 60_000;
const CAPACITY = 256;

const clips = new Map<string, { audio: Buffer; expires: number }>();

export const GATHERER_AUDIO_ROUTE = '/api/calls/gatherer-audio';

function sweep(now = Date.now()) {
  for (const [token, clip] of clips) if (clip.expires <= now) clips.delete(token);
  while (clips.size >= CAPACITY) clips.delete(clips.keys().next().value!);
}

export function storeGathererAudio(publicBaseUrl: string, audio: Buffer): string {
  sweep();
  const token = randomBytes(24).toString('base64url');
  clips.set(token, { audio, expires: Date.now() + LIFETIME_MS });
  return `${publicBaseUrl}${GATHERER_AUDIO_ROUTE}/${token}.wav`;
}

export function createGathererAudioRouter(): Router {
  const router = Router();
  router.get('/:token', (req, res) => {
    const token = String(req.params.token).replace(/\.wav$/, '');
    const clip = clips.get(token);
    if (!clip || clip.expires <= Date.now()) {
      res.status(404).end();
      return;
    }
    res.set('Cache-Control', 'private, no-store').type('audio/wav').send(clip.audio);
  });
  return router;
}
