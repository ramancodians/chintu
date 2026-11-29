/** Audio-maker configuration for prerecorded speech through OpenRouter. */
import path from 'node:path';
import { openRouterModels } from '../../config/ai-models';

export const TTS_MODEL = openRouterModels.speech.model;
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
 * Plivo clips are 8 kHz, mono PCM16 WAV. The speech model returns 24 kHz PCM.
 */
export const OUTPUT_SAMPLE_RATE = 8_000;

/** Max characters per clip (one prompt, not a monologue). */
export const MAX_CLIP_CHARS = 1_500;
/** Max clips kept per business. */
export const MAX_CLIPS_PER_BUSINESS = 200;

/** Clips and IVR menus live on disk under backend/data/call-audio/<businessId>/ (gitignored). */
export const AUDIO_ROOT = path.join(import.meta.dir, '../../data/call-audio');
