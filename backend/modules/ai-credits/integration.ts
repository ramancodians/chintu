import type { Request, Response } from 'express';
import { z } from 'zod';
import { featureForTool } from '../../../shared/features';
import type { PrismaClient } from '../../generated/prisma/client';
import { mcpBusinessRights } from '../mcp/auth';
import { McpDomainError, type JsonObject } from '../mcp/contracts';
import { activeFeatureIds } from '../payments/features';
import { fingerprintAiCreditRequest, withAiCredits } from './metering';
import {
  AI_CREDIT_FEATURES,
  AiCreditPriceError,
  createAiCreditPricePolicy,
  type AiCreditFeature,
} from './pricing';
import { AiCreditError, AiCreditService } from './service';

export const creditAdmissionFields = {
  idempotency_key: z
    .string()
    .trim()
    .min(8)
    .max(120)
    .regex(/^[A-Za-z0-9_.:-]+$/)
    .optional()
    .describe('Unique key for this job. Reuse the same key and inputs after a retry.'),
  max_credits: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .optional()
    .describe('Maximum credits approved by the business user. Estimate the job and confirm with them first.'),
};

const admissionSchema = z.object(creditAdmissionFields);
export type CreditAdmission = z.infer<typeof admissionSchema>;

export function creditAdmissionFromHeaders(req: Pick<Request, 'get'>): CreditAdmission {
  const limit = req.get('X-D10-Max-Credits');
  return admissionSchema.parse({
    idempotency_key: req.get('Idempotency-Key'),
    max_credits: limit === undefined ? undefined : /^\d+$/.test(limit) ? Number(limit) : NaN,
  });
}

class RecordedAiFailure extends Error {
  constructor(
    readonly original: unknown,
    readonly receipt: JsonObject,
  ) {
    super('The AI job failed. No credits were charged.');
  }
}

export function unwrapAiCreditFailure(error: unknown): { original: unknown; receipt?: JsonObject } {
  return error instanceof RecordedAiFailure
    ? { original: error.original, receipt: error.receipt }
    : { original: error };
}

function mediaToolFor(feature: AiCreditFeature) {
  if (feature === AI_CREDIT_FEATURES.IVR_AUDIO) return 'make_call_audio';
  if (feature === AI_CREDIT_FEATURES.IMAGE_1K || feature === AI_CREDIT_FEATURES.IMAGE_2K) return 'make_image';
  return null;
}

export async function requireAiBusinessAccess(
  prisma: PrismaClient,
  businessId: string,
  actorId: string,
  feature: AiCreditFeature,
) {
  const rights = await mcpBusinessRights(prisma, actorId, businessId).catch(() => null);
  const tool = mediaToolFor(feature);
  const scope = tool === 'make_call_audio' ? 'biz:communications:write' : 'biz:website:write';
  if (!rights?.scopes.includes('biz:ai:use') || (tool && !rights.scopes.includes(scope)))
    throw new McpDomainError('FORBIDDEN', 'You do not have permission to run this AI job.');
}

export async function runAccountedAi<T extends JsonObject>(
  prisma: PrismaClient,
  options: Omit<
    Parameters<typeof withAiCredits<T>>[0],
    'service' | 'policy' | 'requestKey' | 'requestFingerprint' | 'authorizedMaxCredits' | 'authorizeNewWork'
  > & {
    admission?: CreditAdmission;
    request: unknown;
  },
): Promise<JsonObject> {
  const { admission, request, ...input } = options;
  const secret = process.env.D10_LITE_AI_CREDIT_FINGERPRINT_SECRET || process.env.JWT_SECRET;
  const requestFingerprint =
    admission?.idempotency_key && secret
      ? fingerprintAiCreditRequest(secret, { actorId: input.actorId, request })
      : undefined;
  const policy = createAiCreditPricePolicy();
  const directWeb = ['web', 'api'].includes(input.channel);
  if (directWeb) await requireAiBusinessAccess(prisma, input.businessId, input.actorId, input.feature);
  const tool = directWeb ? mediaToolFor(input.feature) : null;
  const entitlement = tool ? featureForTool(tool) : undefined;
  const outcome = await withAiCredits<T>({
    ...input,
    service: new AiCreditService(prisma),
    policy,
    requestKey: admission?.idempotency_key,
    requestFingerprint,
    authorizedMaxCredits: admission?.max_credits,
    authorizeNewWork: entitlement
      ? async (quote) => {
          if (
            quote.mode === 'pilot' &&
            !(await activeFeatureIds(prisma, input.businessId)).includes(entitlement)
          )
            throw new McpDomainError('FEATURE_REQUIRED', 'Enable this feature before using it.');
        }
      : undefined,
  });
  const receipt = outcome.job
    ? {
        job_id: outcome.job.id,
        status: outcome.job.status,
        max_credits: outcome.job.maxCredits,
        charged_credits: outcome.job.chargedCredits,
        delivered_units: outcome.job.deliveredUnits,
        price_version: outcome.job.priceVersion,
        evidence_incomplete: outcome.job.evidenceIncomplete,
      }
    : null;
  if (outcome.status === 'executed')
    return receipt ? { ...outcome.value, ai_credit: receipt } : outcome.value;
  if (outcome.status === 'pending')
    return {
      status: 'pending',
      ai_credit: receipt,
      reason: outcome.reason,
      message: 'Check the AI credit receipt before retrying.',
    };
  if (outcome.status === 'failed') {
    if (outcome.error && receipt) throw new RecordedAiFailure(outcome.error, receipt);
    if (outcome.error) throw outcome.error;
    return { status: 'failed', ai_credit: receipt };
  }
  return { status: 'replayed', ai_credit: receipt, result_ref: outcome.resultRef ?? null };
}

export function throwMcpAiCreditFailure(error: unknown): never {
  if (error instanceof RecordedAiFailure)
    throw new McpDomainError('AI_JOB_FAILED', error.message, { ai_credit: error.receipt });
  if (error instanceof AiCreditError) throw new McpDomainError(error.code, error.message);
  throw error;
}

export function sendAiCreditError(res: Response, error: unknown): boolean {
  if (error instanceof McpDomainError && ['FORBIDDEN', 'FEATURE_REQUIRED'].includes(error.code)) {
    res.status(403).json({ error: error.message, code: error.code });
    return true;
  }
  if (error instanceof AiCreditPriceError) {
    res
      .status(error.code === 'INVALID_PRICE_CONFIGURATION' ? 503 : 400)
      .json({ error: error.message, code: error.code });
    return true;
  }
  if (!(error instanceof AiCreditError)) return false;
  const status = {
    INSUFFICIENT_CREDITS: 402,
    INVALID_ARGUMENT: 400,
    NOT_FOUND: 404,
    CONFLICT: 409,
    UNAVAILABLE: 503,
  }[error.code];
  res.status(status).json({ error: error.message, code: error.code });
  return true;
}
