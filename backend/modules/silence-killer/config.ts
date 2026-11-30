/**
 * Silence Killer configuration. Hardcoded on purpose (Raman's rule: no env vars for tuning knobs).
 * Every timing is in milliseconds.
 */
import path from 'node:path';
import { openRouterModels } from '../../config/ai-models';

export const silenceKillerTimings = {
  /** Wait this long after the caller's turn ends before the first filler. */
  firstFillerMs: 800,
  /** Another filler this long after the previous one started, while processing still runs. */
  repeatAfterMs: 3_000,
  /** Minimum quiet between two fillers (also used to queue a contextual filler behind a playing one). */
  betweenFillersMs: 250,
  /** When the reply is ready and the filler has at most this much left, let it finish instead of cutting it. */
  tailGraceMs: 400,
  /** Give up on a gap after this long (matches the reception conversation's 15 s turn timeout). */
  maxGapMs: 15_000,
} as const;

export const silenceKillerLimits = {
  maxFillersPerGap: 3,
  /** Per-provider overrides. Gemini Live decides turns itself, so the local VAD can fire on a turn it ignores. */
  providers: { 'gemini-live': { maxFillersPerGap: 1 } } as Record<string, { maxFillersPerGap?: number }>,
  /** Fillers are Hinglish: play them only when the call runs in one of these (or before a language is known). */
  languages: ['hi', 'en', 'ur'] as readonly string[],
} as const;

/** Same voice as the live reception line (Charon, warm Indian man), so the filler and the reply sound like one speaker. */
export const fillerVoice = openRouterModels.speech.voice;
export const fillerStyle =
  'A warm, conversational Indian man speaking clearly on a phone call. Say it casually and briefly, like a natural aside while checking something. Natural Hinglish.';

/** Clips ship with the image (content-addressed WAVs + manifest), written by scripts/seed-silence-killer.ts. */
export const FILLER_LIBRARY_DIR = path.join(import.meta.dir, 'clips');

export type FillerCategory = 'generic' | 'search' | 'booking' | 'customer' | 'payment' | 'knowledge';
/** `first` = opener for the first filler of a gap, `hold` = for the 2nd/3rd filler when it is taking longer. */
export type FillerStage = 'first' | 'hold';

export interface FillerLine {
  category: FillerCategory;
  stage: FillerStage;
  text: string;
}

const generic = (stage: FillerStage, ...texts: string[]): FillerLine[] =>
  texts.map((text) => ({ category: 'generic', stage, text }));
const contextual = (category: FillerCategory, ...texts: string[]): FillerLine[] =>
  texts.map((text) => ({ category, stage: 'first', text }));

/**
 * Male first person (raha hoon / dekhta hoon), matching Chintu. Short, natural asides only: no "please wait a
 * minute" politeness. Removing a line is free; a new line needs its clip seeded (scripts/seed-silence-killer.ts).
 */
export const fillerLines: FillerLine[] = [
  ...generic(
    'first',
    'अच्छा, एक second…',
    'ठीक है, मैं देखता हूँ…',
    'हाँ हाँ, let me check…',
    'बस एक second…',
    'अच्छा, मैं सोचता हूँ…',
    'हम्म, ठीक है…',
    'जी, मैं check कर रहा हूँ…',
    'ओके, एक moment…',
    'हाँ जी, बस देख रहा हूँ…',
    'अच्छा अच्छा, समझ गया…',
    'हम्म, let me see…',
    'बिल्कुल, एक second…',
  ),
  ...generic('hold', 'बस थोड़ा सा और…', 'जी, लगभग हो गया…', 'बस आ गया, एक moment…', 'हाँ, मैं अभी बताता हूँ…'),
  ...contextual(
    'search',
    'Google पे search कर रहा हूँ…',
    'एक second, online देख रहा हूँ…',
    'मैं search कर रहा हूँ, बस एक moment…',
    'अभी web पे check कर रहा हूँ…',
  ),
  ...contextual(
    'booking',
    'Calendar check कर रहा हूँ…',
    'एक second, slots देख रहा हूँ…',
    'मैं available time देख रहा हूँ…',
    'Booking check कर रहा हूँ, बस एक moment…',
  ),
  ...contextual(
    'customer',
    'आपका record देख रहा हूँ…',
    'एक second, आपकी details निकाल रहा हूँ…',
    'मैं आपकी profile check कर रहा हूँ…',
    'बस आपका account देख रहा हूँ…',
  ),
  ...contextual(
    'payment',
    'Payment link बना रहा हूँ…',
    'एक second, payment details देख रहा हूँ…',
    'मैं link तैयार कर रहा हूँ…',
    'बस payment check कर रहा हूँ…',
  ),
  ...contextual(
    'knowledge',
    'Details देख रहा हूँ…',
    'एक second, information check कर रहा हूँ…',
    'मैं ये देख लेता हूँ…',
    'बस सही जानकारी निकाल रहा हूँ…',
  ),
];

/** Tool name → filler category. First match wins; anything else gets a generic filler. */
export const toolCategoryRules: Array<{ category: FillerCategory; pattern: RegExp }> = [
  { category: 'search', pattern: /search|google|web|browse|lookup_online/i },
  { category: 'payment', pattern: /pay|invoice|razorpay|checkout|refund|link/i },
  { category: 'booking', pattern: /book|slot|calendar|appointment|availab|schedul|reschedul/i },
  { category: 'customer', pattern: /customer|caller|contact|profile|client|patient|member|record/i },
  { category: 'knowledge', pattern: /knowledge|kb_|faq|note|document|service|hours|price|business/i },
];

export function categoryForTool(toolName: string): FillerCategory {
  return toolCategoryRules.find((rule) => rule.pattern.test(toolName))?.category ?? 'generic';
}
