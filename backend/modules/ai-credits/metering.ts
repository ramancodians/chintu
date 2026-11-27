import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { stableJson } from '../mcp/contracts';
import {
  AiCreditPriceError,
  type AiCreditFeature,
  type AiCreditPricePolicy,
  type AiCreditQuote,
} from './pricing';
import { AiCreditError, type AiCreditService } from './service';

type MeteringService = Pick<AiCreditService, 'findJobByRequest' | 'reserve' | 'settle' | 'recordCost'>;
type StoredJob = Awaited<ReturnType<MeteringService['reserve']>>['job'];
const maxStoredInteger = 2_147_483_647;
const measuredInteger = z.number().int().min(0).max(maxStoredInteger);
const fingerprint = /^[a-f0-9]{64}$/;
const publicKey = /^[A-Za-z0-9_.:-]{8,120}$/;

const resultRefSchema = z.strictObject({
  kind: z.enum(['assistant_run', 'business_profile', 'image_batch', 'audio_batch']),
  ids: z
    .array(z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/))
    .min(1)
    .max(13),
});
const refKinds: Partial<Record<AiCreditFeature, AiCreditResultRef['kind']>> = {
  assistant_text: 'assistant_run',
  profile_refresh: 'business_profile',
  image_1k: 'image_batch',
  image_2k: 'image_batch',
  ivr_audio: 'audio_batch',
};
const safeStoredResult = z.strictObject({
  resultRef: resultRefSchema.optional(),
  evidenceIncomplete: z.boolean(),
});
const safePriceSnapshot = z.object({ requestedUnits: z.number().int().positive() });
const machineField = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/);
const supplierSchema = z.strictObject({
  attemptKey: z.string().min(1).max(240),
  provider: machineField,
  payer: z.enum(['d10', 'customer', 'unknown']),
  source: machineField,
  status: z.enum(['reported', 'estimated', 'unknown', 'zero']),
  costMicros: measuredInteger.nullable().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .optional(),
  model: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,2}$/)
    .max(160)
    .nullable()
    .optional(),
  inputTokens: measuredInteger.nullable().optional(),
  outputTokens: measuredInteger.nullable().optional(),
  cachedInputTokens: measuredInteger.nullable().optional(),
  reasoningTokens: measuredInteger.nullable().optional(),
  units: measuredInteger.nullable().optional(),
});

export type AiCreditResultRef = z.output<typeof resultRefSchema>;
export type AiSupplierCostEvidence = z.input<typeof supplierSchema>;
export type AiSupplierCostRecord = 'recorded' | 'duplicate' | 'unavailable' | 'inactive';

export interface AiCreditMeter {
  businessId: string;
  actorId: string;
  channel: string;
  feature: AiCreditFeature;
  jobId: string;
  quote: Readonly<AiCreditQuote>;
  recordCost(evidence: AiSupplierCostEvidence): Promise<AiSupplierCostRecord>;
}

export interface AiCreditJobReceipt {
  id: string;
  status: StoredJob['status'];
  maxCredits: number;
  chargedCredits: number | null;
  deliveredUnits: number | null;
  priceVersion: string;
  createdAt: Date;
  settledAt: Date | null;
  evidenceIncomplete: boolean;
}

export type AiCreditOutcome<T> =
  | { status: 'executed'; job: AiCreditJobReceipt | null; value: T; resultRef: AiCreditResultRef | null }
  | { status: 'replayed'; job: AiCreditJobReceipt; resultRef: AiCreditResultRef | null }
  | {
      status: 'pending';
      job: AiCreditJobReceipt;
      reason: 'in_progress' | 'uncertain_provider_result' | 'reconciliation_required';
    }
  | { status: 'failed'; job: AiCreditJobReceipt | null; error?: unknown };

export interface AiCreditRunOptions<T> {
  service: MeteringService;
  policy: AiCreditPricePolicy;
  businessId: string;
  actorId: string;
  channel: string;
  feature: AiCreditFeature;
  requestedUnits?: number;
  requestKey?: string;
  requestFingerprint?: string;
  authorizedMaxCredits?: number;
  authorizeNewWork?: (quote: AiCreditQuote) => Promise<void>;
  source?: 'live' | 'mock' | 'internal';
  classifyFailure?: (error: unknown) => 'failed' | 'uncertain';
  useCached?: () => Promise<T | null>;
  execute: (meter: AiCreditMeter | null) => Promise<{
    value: T;
    deliveredUnits?: number;
    /** Indicate usable output when no newly billable units were delivered. */
    completed?: boolean;
    resultRef?: AiCreditResultRef;
  }>;
}

const activeMeter = new AsyncLocalStorage<AiCreditMeter | null>();

export function getAiCreditMeter(): AiCreditMeter | undefined {
  return activeMeter.getStore() ?? undefined;
}

export function withAiCreditMeter<T>(meter: AiCreditMeter | null, work: () => T): T {
  return activeMeter.run(meter, work);
}

export function recordAiSupplierCost(
  evidence: AiSupplierCostEvidence,
  meter: AiCreditMeter | null | undefined = getAiCreditMeter(),
): Promise<AiSupplierCostRecord> {
  return meter ? meter.recordCost(evidence) : Promise.resolve('inactive');
}

export function isUncertainAiHttpStatus(status: number | undefined) {
  return status === 408 || status === 425 || (status ?? 0) >= 500;
}

/** Key opaque request material with a deployment-stable secret. Only the digest enters the ledger. */
export function fingerprintAiCreditRequest(secret: string, payload: unknown): string {
  if (!secret) throw new AiCreditError('UNAVAILABLE', 'AI credit retry verification is unavailable.');
  try {
    const encoded = JSON.stringify(payload);
    return createHmac('sha256', secret)
      .update('d10-lite:ai-credit-fingerprint:v1\0')
      .update(stableJson(JSON.parse(encoded)))
      .digest('hex');
  } catch {
    throw new AiCreditError('INVALID_ARGUMENT', 'AI credit request inputs must be JSON-compatible.');
  }
}

const opaqueKey = (purpose: 'request' | 'attempt', value: string) =>
  createHash('sha256').update(`d10-lite:ai-credit-${purpose}:v1\0`).update(value).digest('hex');

function storedResult(job: StoredJob) {
  const parsed = safeStoredResult.safeParse(job.result);
  return parsed.success ? parsed.data : null;
}

function receipt(job: StoredJob): AiCreditJobReceipt {
  return {
    id: job.id,
    status: job.status,
    maxCredits: job.maxCredits,
    chargedCredits: job.chargedCredits,
    deliveredUnits: job.deliveredUnits,
    priceVersion: job.priceVersion,
    createdAt: job.createdAt,
    settledAt: job.settledAt,
    evidenceIncomplete: storedResult(job)?.evidenceIncomplete ?? false,
  };
}

function resume<T>(
  job: StoredJob,
  options: AiCreditRunOptions<T>,
  requestedUnits: number,
): AiCreditOutcome<T> {
  const snapshot = safePriceSnapshot.safeParse(job.priceSnapshot);
  if (
    job.actorId !== options.actorId ||
    job.feature !== options.feature ||
    job.requestFingerprint !== (options.requestFingerprint ?? null) ||
    !snapshot.success ||
    requestedUnits !== snapshot.data.requestedUnits
  ) {
    throw new AiCreditError('CONFLICT', 'This AI request key is already bound to a different request.');
  }
  if (job.status === 'pending') return { status: 'pending', job: receipt(job), reason: 'in_progress' };
  if (job.status === 'failed') return { status: 'failed', job: receipt(job) };
  return { status: 'replayed', job: receipt(job), resultRef: storedResult(job)?.resultRef ?? null };
}

function prepareEvidence(value: AiSupplierCostEvidence) {
  const cost = supplierSchema.parse(value);
  if (cost.status === 'unknown' && cost.costMicros != null)
    throw new Error('Unknown evidence cannot include a supplier amount');
  if (cost.status === 'zero' && (cost.costMicros ?? 0) !== 0)
    throw new Error('Confirmed zero evidence cannot include a positive supplier amount');
  if (
    (cost.status === 'reported' || cost.status === 'estimated') &&
    (!(cost.costMicros && cost.costMicros > 0) || !cost.currency)
  )
    throw new Error('Measured supplier amounts require a positive amount and currency');
  return {
    ...cost,
    attemptKey: opaqueKey('attempt', `${cost.provider}\0${cost.attemptKey}`),
    costMicros: cost.status === 'zero' ? 0 : cost.costMicros,
  };
}

function createMeter<T>(options: AiCreditRunOptions<T>, jobId: string, quote: AiCreditQuote) {
  const pending = new Set<Promise<AiSupplierCostRecord>>();
  let observed = false;
  let failed = false;
  const meter: AiCreditMeter = {
    businessId: options.businessId,
    actorId: options.actorId,
    channel: options.channel,
    feature: options.feature,
    jobId,
    quote,
    recordCost(evidence) {
      const entry = (async (): Promise<AiSupplierCostRecord> => {
        try {
          const outcome = await options.service.recordCost({
            ...prepareEvidence(evidence),
            businessId: options.businessId,
            jobId,
          });
          observed = true;
          return outcome.created ? 'recorded' : 'duplicate';
        } catch {
          failed = true;
          console.warn('[ai-credits] supplier evidence could not be recorded', {
            jobId,
            feature: options.feature,
          });
          return 'unavailable';
        }
      })();
      pending.add(entry);
      void entry.then(() => pending.delete(entry));
      return entry;
    },
  };
  return {
    meter,
    async evidenceIncomplete(expectingObservation: boolean) {
      await Promise.all(pending);
      return failed || (expectingObservation && !observed);
    },
  };
}

function getQuote<T>(options: AiCreditRunOptions<T>, requestedUnits: number) {
  try {
    const quote = options.policy.quote({
      businessId: options.businessId,
      feature: options.feature,
      requestedUnits,
    });
    if (quote.status !== 'available')
      throw new AiCreditError('UNAVAILABLE', 'This AI feature is unavailable for credit execution.');
    return quote;
  } catch (error) {
    if (error instanceof AiCreditPriceError) {
      const code = error.code === 'INVALID_PRICE_CONFIGURATION' ? 'UNAVAILABLE' : 'INVALID_ARGUMENT';
      throw new AiCreditError(code, error.message);
    }
    throw error;
  }
}

/** Authorize once, run once, record supplier evidence separately, then settle only usable units. */
export async function withAiCredits<T>(options: AiCreditRunOptions<T>): Promise<AiCreditOutcome<T>> {
  const { service, businessId, actorId, channel, feature, requestFingerprint } = options;
  const requestedUnits = options.requestedUnits ?? 1;
  if (!Number.isSafeInteger(requestedUnits) || requestedUnits < 1)
    throw new AiCreditError('INVALID_ARGUMENT', 'Requested AI units must be a positive whole number.');
  if (options.requestKey !== undefined && !publicKey.test(options.requestKey))
    throw new AiCreditError('INVALID_ARGUMENT', 'Provide a valid idempotency key for this AI request.');
  if (requestFingerprint !== undefined && !fingerprint.test(requestFingerprint))
    throw new AiCreditError('INVALID_ARGUMENT', 'Invalid AI credit request fingerprint.');

  const request = {
    businessId,
    channel,
    feature,
    requestKey: opaqueKey('request', options.requestKey ?? randomUUID()),
  };
  const existing = options.requestKey ? await service.findJobByRequest(request) : null;
  if (existing) return resume(existing, options, requestedUnits);
  if (options.source === 'mock' || options.source === 'internal') {
    try {
      const result = await withAiCreditMeter(null, () => options.execute(null));
      return { status: 'executed', job: null, value: result.value, resultRef: null };
    } catch (error) {
      return { status: 'failed', job: null, error };
    }
  }
  if (options.useCached) {
    const cached = await withAiCreditMeter(null, options.useCached);
    if (cached !== null) return { status: 'executed', job: null, value: cached, resultRef: null };
  }
  if (options.requestKey && !requestFingerprint)
    throw new AiCreditError('UNAVAILABLE', 'AI credit retry verification is unavailable.');

  const quote = Object.freeze(getQuote(options, requestedUnits));
  await options.authorizeNewWork?.(quote);
  if (quote.mode === 'pilot') {
    if (!options.requestKey)
      throw new AiCreditError(
        'INVALID_ARGUMENT',
        'Provide an idempotency key for this approved AI credit job.',
      );
    if (
      options.authorizedMaxCredits === undefined ||
      !Number.isSafeInteger(options.authorizedMaxCredits) ||
      options.authorizedMaxCredits < quote.maxCredits
    )
      throw new AiCreditError(
        'INVALID_ARGUMENT',
        'Approve the current maximum AI credit amount before submitting this job.',
      );
  }

  let reservation: Awaited<ReturnType<MeteringService['reserve']>>;
  try {
    reservation = await service.reserve({
      ...request,
      actorId,
      requestFingerprint,
      priceVersion: quote.priceVersion,
      maxCredits: quote.maxCredits,
      priceSnapshot: { ...quote },
    });
  } catch (error) {
    const raced = options.requestKey ? await service.findJobByRequest(request) : null;
    if (raced) return resume(raced, options, requestedUnits);
    throw error;
  }
  if (!reservation.created) return resume(reservation.job, options, requestedUnits);
  const job = reservation.job;
  const work = createMeter(options, job.id, quote);
  const pending = (reason: 'uncertain_provider_result' | 'reconciliation_required'): AiCreditOutcome<T> => ({
    status: 'pending',
    job: receipt(job),
    reason,
  });
  let result: Awaited<ReturnType<AiCreditRunOptions<T>['execute']>>;
  try {
    result = await withAiCreditMeter(work.meter, () => options.execute(work.meter));
  } catch (error) {
    const evidenceIncomplete = await work.evidenceIncomplete(true);
    try {
      if (options.classifyFailure?.(error) === 'uncertain') return pending('uncertain_provider_result');
    } catch {
      console.warn('[ai-credits] provider outcome could not be classified', { jobId: job.id, feature });
      return pending('reconciliation_required');
    }
    try {
      const settled = await service.settle({
        businessId,
        jobId: job.id,
        credits: 0,
        status: 'failed',
        deliveredUnits: 0,
        result: { evidenceIncomplete },
      });
      return { status: 'failed', job: receipt(settled.job), error };
    } catch {
      console.warn('[ai-credits] failed-work settlement requires reconciliation', { jobId: job.id, feature });
      return pending('reconciliation_required');
    }
  }

  const deliveredUnits = result.deliveredUnits ?? requestedUnits;
  const observedIncomplete = await work.evidenceIncomplete(deliveredUnits > 0);
  if (!Number.isSafeInteger(deliveredUnits) || deliveredUnits < 0 || deliveredUnits > quote.requestedUnits) {
    console.warn('[ai-credits] delivered units exceeded approved bounds', { jobId: job.id, feature });
    return pending('reconciliation_required');
  }
  const parsedRef = resultRefSchema.safeParse(result.resultRef);
  const resultRef = parsedRef.success && parsedRef.data.kind === refKinds[feature] ? parsedRef.data : null;
  const evidenceIncomplete = observedIncomplete || (result.resultRef !== undefined && resultRef === null);
  const retailCredits = quote.mode === 'pilot' ? (quote.creditsPerUnit ?? 0) * deliveredUnits : 0;
  try {
    const settled = await service.settle({
      businessId,
      jobId: job.id,
      credits: retailCredits,
      status: deliveredUnits > 0 || result.completed === true ? 'succeeded' : 'failed',
      deliveredUnits,
      result: { ...(resultRef ? { resultRef } : {}), evidenceIncomplete },
    });
    return { status: 'executed', job: receipt(settled.job), value: result.value, resultRef };
  } catch {
    console.warn('[ai-credits] delivered-work settlement requires reconciliation', {
      jobId: job.id,
      feature,
    });
    return pending('reconciliation_required');
  }
}
