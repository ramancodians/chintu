/**
 * audio-maker configuration: every line a caller hears is pre-created Gemini TTS audio. Hardcoded on purpose
 * (no env sprawl); the only env input is the shared GEMINI_API_KEY.
 */
import path from 'node:path';

/**
 * Gemini 3.8 Flash TTS ("studio-grade voice fidelity, expressive acting"), Hindi supported. Called through the
 * Interactions API. Source: ai.google.dev/gemini-api/docs/speech-generation and /pricing (checked 2026-11-20).
 */
export const TTS_MODEL = 'gemini-3.8-flash-tts';
export const TTS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
export const TTS_TIMEOUT_MS = 60_000;

/** Gemini TTS prebuilt voices (name → character), from the speech-generation docs. */
export const VOICES: Record<string, string> = {
  Zephyr: 'Bright',
  Puck: 'Upbeat',
  Charon: 'Informative',
  Kore: 'Firm',
  Fenrir: 'Excitable',
  Leda: 'Youthful',
  Orus: 'Firm',
  Aoede: 'Breezy',
  Callirrhoe: 'Easy-going',
  Autonoe: 'Bright',
  Enceladus: 'Breathy',
  Iapetus: 'Clear',
  Umbriel: 'Easy-going',
  Algieba: 'Smooth',
  Despina: 'Smooth',
  Erinome: 'Clear',
  Algenib: 'Gravelly',
  Rasalgethi: 'Informative',
  Laomedeia: 'Upbeat',
  Achernar: 'Soft',
  Alnilam: 'Firm',
  Schedar: 'Even',
  Gacrux: 'Mature',
  Pulcherrima: 'Forward',
  Achird: 'Friendly',
  Zubenelgenubi: 'Casual',
  Vindemiatrix: 'Gentle',
  Sadachbia: 'Lively',
  Sadaltager: 'Knowledgeable',
  Sulafat: 'Warm',
};
export const DEFAULT_VOICE = 'Kore';
export const DEFAULT_STYLE = 'warm, friendly and clear phone receptionist; natural pace';

/**
 * Telephony output: Plivo <Play> takes WAV/MP3; 8 kHz 16-bit mono is the phone-native format. Gemini returns
 * 24 kHz WAV (the documented `sample_rate` option is rejected today), so clips are resampled to 8 kHz here.
 */
export const OUTPUT_SAMPLE_RATE = 8_000;

/** Max characters per clip (one prompt, not a monologue). */
export const MAX_CLIP_CHARS = 1_500;
/** Max clips kept per business. */
export const MAX_CLIPS_PER_BUSINESS = 200;

/** Clips and IVR menus live on disk under backend/data/call-audio/<businessId>/ (gitignored). */
export const AUDIO_ROOT = path.join(import.meta.dir, '../../data/call-audio');

/**
 * Gemini API paid-tier price: $0.50 per 1M text input tokens and $9.00 per 1M audio output tokens through
 * 2026-12-31 (≈ $0.00225 per 10 s), then $1.00 / $18.00.
 */
export function ttsCostUsd(inputTokens: number, outputTokens: number, at: Date = new Date()): number {
  const later = at.toISOString().slice(0, 10) >= '2027-01-01';
  const usd = (inputTokens * (later ? 1 : 0.5) + outputTokens * (later ? 18 : 9)) / 1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}
