import { createHash } from 'node:crypto';
import { z } from 'zod';

export const AI_CREDIT_FEATURES = {
  ASSISTANT_TEXT: 'assistant_text',
  PROFILE_REFRESH: 'profile_refresh',
  IMAGE_1K: 'image_1k',
  IMAGE_2K: 'image_2k',
  IVR_AUDIO: 'ivr_audio',
  LIVE_CALL: 'live_call',
  TRANSCRIPTION: 'transcription',
} as const;

export type AiCreditFeature = (typeof AI_CREDIT_FEATURES)[keyof typeof AI_CREDIT_FEATURES];
export type AiCreditPriceMode = 'shadow' | 'pilot';
const STORAGE_CREDIT_LIMIT = 2_147_483_647;

const features = {
  assistant_text: { unit: 'completed_task', maxUnits: 1, state: 'pilot' },
  profile_refresh: { unit: 'completed_build', maxUnits: 1, state: 'shadow' },
  image_1k: { unit: 'image', maxUnits: 4, state: 'pilot' },
  image_2k: { unit: 'image', maxUnits: 4, state: 'pilot' },
  ivr_audio: { unit: 'new_clip', maxUnits: 13, state: 'pilot' },
  live_call: { unit: 'connected_ai_minute', maxUnits: STORAGE_CREDIT_LIMIT, state: 'unavailable' },
  transcription: { unit: 'audio_minute', maxUnits: STORAGE_CREDIT_LIMIT, state: 'unavailable' },
} as const satisfies Record<AiCreditFeature, { unit: string; maxUnits: number; state: string }>;

export function isAiCreditFeature(value: unknown): value is AiCreditFeature {
  return typeof value === 'string' && Object.hasOwn(features, value);
}

export class AiCreditPriceError extends Error {
  constructor(
    public readonly code: 'INVALID_PRICE_CONFIGURATION' | 'INVALID_FEATURE' | 'INVALID_QUANTITY',
    message: string,
  ) {
    super(message);
    this.name = 'AiCreditPriceError';
  }
}

export interface AiCreditQuoteInput {
  businessId: string;
  feature: AiCreditFeature;
  requestedUnits?: number;
}

export interface AiCreditQuote {
  feature: AiCreditFeature;
  status: 'available' | 'unavailable';
  reason?: 'FEATURE_UNAVAILABLE' | 'RATE_UNAVAILABLE';
  mode: AiCreditPriceMode;
  unit: (typeof features)[AiCreditFeature]['unit'];
  requestedUnits: number;
  priceVersion: string;
  creditsPerUnit: number | null;
  maxCredits: number;
  estimatedCredits: number | null;
}

export interface AiCreditPricePolicy {
  quote(input: AiCreditQuoteInput): AiCreditQuote;
}

const credits = z.number().int().min(0).max(STORAGE_CREDIT_LIMIT);
const approvedRates = z
  .object({
    version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/),
    rates: z.partialRecord(z.enum(Object.values(AI_CREDIT_FEATURES)), credits),
  })
  .strict();

function configuredRates(raw: string | undefined) {
  if (!raw?.trim()) return null;
  try {
    const config = approvedRates.parse(JSON.parse(raw));
    for (const feature of Object.keys(config.rates) as AiCreditFeature[]) {
      if (
        features[feature].state !== 'unavailable' &&
        (config.rates[feature] ?? 0) * features[feature].maxUnits > STORAGE_CREDIT_LIMIT
      )
        throw new Error('Exceeds the credit storage limit');
    }
    return config;
  } catch {
    throw new AiCreditPriceError(
      'INVALID_PRICE_CONFIGURATION',
      'The approved AI credit rate card is invalid.',
    );
  }
}

/** Rate card format: { "version": "approved-version", "rates": { "assistant_text": <whole credits> } }. */
export function createAiCreditPricePolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AiCreditPricePolicy {
  const configuredMode = env.D10_LITE_AI_CREDIT_MODE?.trim() || 'shadow';
  if (configuredMode !== 'shadow' && configuredMode !== 'pilot')
    throw new AiCreditPriceError('INVALID_PRICE_CONFIGURATION', 'AI credit mode must be shadow or pilot.');
  const approved = configuredRates(env.D10_LITE_AI_CREDIT_RATE_CARD);
  const pilotBusinesses = new Set(
    (env.D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  );
  if (configuredMode === 'pilot' && (!approved || !pilotBusinesses.size))
    throw new AiCreditPriceError(
      'INVALID_PRICE_CONFIGURATION',
      'AI credit pilot mode requires an approved rate card and an explicit business cohort.',
    );
  const priceIdentity = createHash('sha256')
    .update(
      JSON.stringify({
        policy: 1,
        version: approved?.version ?? null,
        rates: Object.entries(approved?.rates ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      }),
    )
    .digest('hex')
    .slice(0, 24);

  return {
    quote({ businessId, feature, requestedUnits = 1 }) {
      if (!isAiCreditFeature(feature))
        throw new AiCreditPriceError('INVALID_FEATURE', 'Unknown AI credit feature.');
      const spec = features[feature];
      if (!Number.isSafeInteger(requestedUnits) || requestedUnits < 1 || requestedUnits > spec.maxUnits)
        throw new AiCreditPriceError(
          'INVALID_QUANTITY',
          `Requested units must be a whole number from 1 to ${spec.maxUnits}.`,
        );
      const mode =
        configuredMode === 'pilot' && pilotBusinesses.has(businessId) && spec.state === 'pilot'
          ? 'pilot'
          : 'shadow';
      const creditsPerUnit = spec.state === 'unavailable' ? null : (approved?.rates[feature] ?? null);
      const estimatedCredits = creditsPerUnit === null ? null : creditsPerUnit * requestedUnits;
      const reason =
        spec.state === 'unavailable'
          ? 'FEATURE_UNAVAILABLE'
          : mode === 'pilot' && creditsPerUnit === null
            ? 'RATE_UNAVAILABLE'
            : undefined;
      return {
        feature,
        status: reason ? 'unavailable' : 'available',
        ...(reason ? { reason } : {}),
        mode,
        unit: spec.unit,
        requestedUnits,
        priceVersion: `lite-ai-v1:${approved?.version ?? 'unconfigured'}:${priceIdentity}:${mode}`,
        creditsPerUnit,
        maxCredits: mode === 'pilot' ? (estimatedCredits ?? 0) : 0,
        estimatedCredits,
      };
    },
  };
}
