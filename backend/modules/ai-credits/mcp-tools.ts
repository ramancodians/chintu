import { z } from 'zod';
import { featureForTool } from '../../../shared/features';
import { assertMcpPrincipal } from '../mcp/auth';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpDb,
  type McpModuleContribution,
  type McpPrincipal,
  type McpScope,
} from '../mcp/contracts';
import {
  AI_CREDIT_FEATURES,
  AiCreditPriceError,
  type AiCreditFeature,
  type AiCreditPricePolicy,
} from './pricing';
import { AiCreditError, type AiCreditService } from './service';

const billingRead = 'biz:billing:read';
const aiUse = 'biz:ai:use';
const creditUnit = 'credit';
const creditFunding = 'pilot_grants';
const id = z.string().trim().min(1).max(200);
const empty = z.strictObject({});
const jobId = z.strictObject({ job_id: id });
const activity = z.strictObject({
  cursor: z.string().min(1).max(1_000).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const estimate = z.strictObject({
  feature: z.enum(AI_CREDIT_FEATURES),
  requested_units: z
    .number()
    .int()
    .min(1)
    .max(2_147_483_647)
    .describe('1 for text/profile, up to 4 for images, up to 13 for clips.')
    .optional(),
});

type CreditJob = Awaited<ReturnType<AiCreditService['getJob']>>;
type CreditMovement = Awaited<ReturnType<AiCreditService['listActivity']>>['movements'][number];
export type AiCreditReadService = Pick<AiCreditService, 'getBalance' | 'listActivity' | 'getJob'>;
export type AiCreditQuotePolicy = Pick<AiCreditPricePolicy, 'quote'>;

const activities: Record<AiCreditFeature, { label: string; tool: string; requiredScopes?: McpScope[] }> = {
  [AI_CREDIT_FEATURES.ASSISTANT_TEXT]: { label: 'Chintu assistant task', tool: 'run_assistant' },
  [AI_CREDIT_FEATURES.PROFILE_REFRESH]: {
    label: 'Business profile refresh',
    tool: 'run_business_profiler',
    requiredScopes: ['biz:business:read'],
  },
  [AI_CREDIT_FEATURES.IMAGE_1K]: {
    label: '1K brand images',
    tool: 'make_image',
    requiredScopes: ['biz:website:write'],
  },
  [AI_CREDIT_FEATURES.IMAGE_2K]: {
    label: '2K brand images',
    tool: 'make_image',
    requiredScopes: ['biz:website:write'],
  },
  [AI_CREDIT_FEATURES.IVR_AUDIO]: {
    label: 'Phone greeting and prompts',
    tool: 'make_call_audio',
    requiredScopes: ['biz:communications:write'],
  },
  [AI_CREDIT_FEATURES.LIVE_CALL]: { label: 'Live AI call', tool: 'get_reception_status' },
  [AI_CREDIT_FEATURES.TRANSCRIPTION]: { label: 'Call transcription', tool: 'get_call_summary' },
};

function activityLabel(feature: string) {
  return Object.hasOwn(activities, feature) ? activities[feature as AiCreditFeature].label : 'Chintu AI job';
}

async function requireCreditAccess(db: McpDb, principal: McpPrincipal, scope: McpScope) {
  requireMcpScope(principal, scope);
  try {
    await assertMcpPrincipal(db, principal);
  } catch {
    throw new McpDomainError('FORBIDDEN', 'Your current business connection does not allow access.');
  }
  if (principal.subjectUserId === principal.businessOwnerUserId) return 'owner';
  const membership = await db.businessMembership.findUnique({
    where: { businessId_userId: { businessId: principal.businessId, userId: principal.subjectUserId } },
    select: { role: true, status: true },
  });
  if (membership?.status !== 'ACTIVE')
    throw new McpDomainError('FORBIDDEN', 'Your current business connection does not allow access.');
  return membership.role === 'MANAGER' ? 'manager' : 'operator';
}

function requireStatementAccess(role: Awaited<ReturnType<typeof requireCreditAccess>>) {
  if (role !== 'owner' && role !== 'manager')
    throw new McpDomainError(
      'FORBIDDEN',
      'Only the owner or a manager with billing access can read the credit statement.',
    );
}

const safePublicPrice = z.object({ requestedUnits: z.number().int().positive().max(13).optional() });
const status = z.enum(['pending', 'succeeded', 'failed', 'uncertain']);
const safeChannel = z.enum([
  'api',
  'web',
  'mcp',
  'webmcp',
  'assistant',
  'profiler',
  'image_maker',
  'audio_maker',
  'automation',
]);

export function publicAiCreditReceipt(job: CreditJob) {
  const price = safePublicPrice.safeParse(job.priceSnapshot);
  const parsedStatus = status.safeParse(job.status);
  const publicStatus = parsedStatus.success ? parsedStatus.data : 'unknown';
  const terminal = publicStatus === 'succeeded' || publicStatus === 'failed';
  const channel = safeChannel.safeParse(job.channel);
  return {
    job_id: job.id,
    feature: job.feature,
    activity: activityLabel(job.feature),
    actor_user_id: job.actorId,
    channel: channel.success ? channel.data : null,
    status: publicStatus,
    credit_unit: creditUnit,
    requested_units: price.success ? (price.data.requestedUnits ?? null) : null,
    delivered_units: terminal ? job.deliveredUnits : null,
    maximum_credits: job.maxCredits,
    charged_credits: terminal ? job.chargedCredits : null,
    held_credits: terminal ? 0 : publicStatus === 'unknown' ? null : job.maxCredits,
    price_version: job.priceVersion,
    created_at: job.createdAt.toISOString(),
    settled_at: job.settledAt?.toISOString() ?? null,
    updated_at: job.updatedAt.toISOString(),
  };
}

const creditMovementLabels: Record<string, string> = {
  grant: 'Pilot credit grant',
  hold: 'Credits reserved',
  settle: 'AI job charge',
  release: 'Reserved credits returned',
};

function publicCreditMovement(movement: CreditMovement, jobs: Map<string, string>) {
  const feature = movement.jobId ? (jobs.get(movement.jobId) ?? null) : null;
  return {
    movement_id: movement.id,
    job_id: movement.jobId,
    kind: movement.kind,
    description: creditMovementLabels[movement.kind] ?? 'Credit adjustment',
    feature,
    activity: feature ? activityLabel(feature) : null,
    actor_user_id: movement.kind === 'grant' ? null : movement.actorId,
    credits: movement.credits,
    available_delta_credits: movement.availableDelta,
    held_delta_credits: movement.heldDelta,
    created_at: movement.createdAt.toISOString(),
  };
}

function creditReadError(error: unknown): never {
  if (!(error instanceof AiCreditError)) throw error;
  if (error.code === 'NOT_FOUND') throw new McpDomainError('NOT_FOUND', 'Credit receipt not found.');
  if (error.code === 'INVALID_ARGUMENT')
    throw new McpDomainError('INVALID_ARGUMENT', 'Check the credit inquiry fields.');
  throw new McpDomainError('TEMPORARILY_UNAVAILABLE', 'Credit information is temporarily unavailable.');
}

async function readCredits<Value>(read: () => Promise<Value>): Promise<Value> {
  try {
    return await read();
  } catch (error) {
    creditReadError(error);
  }
}

function jsonSchema(schema: z.ZodObject) {
  const { properties, required } = z.toJSONSchema(schema, { io: 'input' });
  return {
    type: 'object' as const,
    additionalProperties: false as const,
    properties: properties ?? {},
    ...(required?.length ? { required } : {}),
  };
}

export function createAiCreditReadApi(credits: AiCreditReadService, pricing: AiCreditQuotePolicy) {
  return {
    async balance(db: McpDb, principal: McpPrincipal, args: unknown) {
      empty.parse(args);
      requireStatementAccess(await requireCreditAccess(db, principal, billingRead));
      const wallet = await readCredits(() => credits.getBalance(principal.businessId));
      return {
        business_id: principal.businessId,
        credit_unit: creditUnit,
        funding: creditFunding,
        available_credits: wallet.availableCredits,
        held_credits: wallet.heldCredits,
        total_granted_credits: wallet.grantedCredits,
        total_spent_credits: wallet.spentCredits,
        reset_at: null,
        purchased_credits: null,
      };
    },
    async activity(db: McpDb, principal: McpPrincipal, args: unknown) {
      const { limit, cursor } = activity.parse(args);
      requireStatementAccess(await requireCreditAccess(db, principal, billingRead));
      const businessId = principal.businessId;
      const page = await readCredits(() => credits.listActivity(businessId, { limit, cursor }));
      const referencedJobs = [...new Set(page.movements.flatMap(({ jobId }) => (jobId ? [jobId] : [])))];
      const jobs = referencedJobs.length
        ? await db.aiCreditJob.findMany({
            where: { businessId, id: { in: referencedJobs } },
            select: { id: true, feature: true },
          })
        : [];
      const features = new Map(jobs.map((job) => [job.id, job.feature]));
      return {
        credit_unit: creditUnit,
        movements: page.movements.map((movement) => publicCreditMovement(movement, features)),
        next_cursor: page.nextCursor,
      };
    },
    async estimate(db: McpDb, principal: McpPrincipal, args: unknown) {
      const input = estimate.parse(args);
      await requireCreditAccess(db, principal, aiUse);
      const { label, tool, requiredScopes = [] } = activities[input.feature];
      let quote;
      try {
        quote = pricing.quote({
          businessId: principal.businessId,
          feature: input.feature,
          requestedUnits: input.requested_units,
        });
      } catch (error) {
        if (!(error instanceof AiCreditPriceError)) throw error;
        if (error.code === 'INVALID_QUANTITY') throw new McpDomainError('INVALID_ARGUMENT', error.message);
        if (error.code === 'INVALID_FEATURE')
          throw new McpDomainError('INVALID_ARGUMENT', 'Choose a supported AI feature.');
        throw new McpDomainError('TEMPORARILY_UNAVAILABLE', 'Credit pricing is temporarily unavailable.');
      }
      const requiredFeature = featureForTool(tool) ?? null;
      const allowedFeature =
        !requiredFeature || !principal.features || principal.features.includes(requiredFeature);
      const allowedScopes = requiredScopes.every((scope) => principal.scopes.includes(scope));
      const priced = quote.status === 'available';
      const wallet =
        priced && allowedFeature && allowedScopes && quote.maxCredits > 0
          ? await readCredits(() => credits.getBalance(principal.businessId))
          : null;
      const fundingAvailable =
        priced && allowedFeature && allowedScopes
          ? wallet
            ? wallet.availableCredits >= quote.maxCredits
            : true
          : null;
      return {
        feature: quote.feature,
        activity: label,
        mode: quote.mode,
        status: quote.status,
        price_status: quote.estimatedCredits === null ? 'unknown' : 'known',
        unavailable_reason: quote.reason ?? null,
        unit: quote.unit,
        requested_units: quote.requestedUnits,
        price_version: quote.priceVersion,
        credit_unit: creditUnit,
        credits_per_unit: priced ? quote.creditsPerUnit : null,
        estimated_credits: priced ? quote.estimatedCredits : null,
        maximum_credits: priced ? quote.maxCredits : null,
        required_feature: requiredFeature,
        may_start_with_credits: priced && allowedFeature && allowedScopes && fundingAvailable === true,
        access_status: !allowedFeature
          ? 'feature_not_enabled'
          : !allowedScopes
            ? 'permission_required'
            : !priced
              ? 'pricing_unavailable'
              : fundingAvailable === false
                ? 'insufficient_credits'
                : 'eligible_for_pricing',
        creates_hold: false,
      };
    },
    async receipt(db: McpDb, principal: McpPrincipal, args: unknown) {
      const { job_id } = jobId.parse(args);
      const role = await requireCreditAccess(db, principal, billingRead);
      const job = await readCredits(() => credits.getJob(principal.businessId, job_id));
      if (role === 'operator' && job.actorId !== principal.subjectUserId)
        throw new McpDomainError('NOT_FOUND', 'Credit receipt not found.');
      return { receipt: publicAiCreditReceipt(job) };
    },
    async ownReceipt(db: McpDb, principal: McpPrincipal, args: unknown) {
      const { job_id } = jobId.parse(args);
      await requireCreditAccess(db, principal, aiUse);
      const job = await readCredits(() => credits.getJob(principal.businessId, job_id));
      if (job.actorId !== principal.subjectUserId)
        throw new McpDomainError('NOT_FOUND', 'Credit receipt not found.');
      return { receipt: publicAiCreditReceipt(job) };
    },
  };
}

export function createAiCreditMcp(
  credits: AiCreditReadService,
  pricing: AiCreditQuotePolicy,
): McpModuleContribution {
  const api = createAiCreditReadApi(credits, pricing);
  const tool = (
    name: string,
    title: string,
    description: string,
    scope: McpScope,
    schema: z.ZodObject,
    read: (db: McpDb, principal: McpPrincipal, args: JsonObject) => Promise<JsonObject>,
  ): McpModuleContribution['mcpTools'][number] => ({
    name,
    description,
    scope,
    inputSchema: jsonSchema(schema),
    annotations: { title, readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: ({ prisma, principal }, args) => read(prisma, principal, args),
  });
  return {
    mcpTools: [
      tool(
        'get_ai_credit_balance',
        'Check AI credit balance',
        'Read the pilot credit balance and current holds. Requires the owner or a manager with billing access.',
        billingRead,
        empty,
        api.balance,
      ),
      tool(
        'list_ai_credit_activity',
        'Read the AI credit statement',
        'List grants, holds, charges and releases in newest-first pages. Requires the owner or a manager with billing access.',
        billingRead,
        activity,
        api.activity,
      ),
      tool(
        'estimate_ai_credit_job',
        'Estimate AI credit usage',
        'Show the versioned price and maximum hold for a Chintu AI job. Performs no AI work and reserves no credits. Accepts up to four images or thirteen clips.',
        aiUse,
        estimate,
        api.estimate,
      ),
      tool(
        'get_ai_credit_receipt',
        'Check an AI job receipt',
        'Read a credit receipt by job ID. The owner or billing manager can see business receipts. Other billing staff can read only their own jobs.',
        billingRead,
        jobId,
        api.receipt,
      ),
      tool(
        'get_my_ai_credit_receipt',
        'Check my AI job receipt',
        'Read the credit receipt of an AI job you started. Use its job ID to check whether a pending job was charged or released.',
        aiUse,
        jobId,
        api.ownReceipt,
      ),
    ],
  };
}
