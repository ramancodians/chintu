import {
  Prisma,
  type AiCreditJob,
  type AiCreditCost,
  type PrismaClient,
} from '../../generated/prisma/client';
import { stableJson } from '../mcp/contracts';

const MAX_INT = 2_147_483_647;
const MAX_JSON_BYTES = 1_048_576;
const MAX_WRITE_ATTEMPTS = 5;

export type AiCreditErrorCode =
  'INSUFFICIENT_CREDITS' | 'CONFLICT' | 'NOT_FOUND' | 'INVALID_ARGUMENT' | 'UNAVAILABLE';

export class AiCreditError extends Error {
  constructor(
    public readonly code: AiCreditErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AiCreditError';
  }
}

export interface AiCreditBalance {
  businessId: string;
  availableCredits: number;
  heldCredits: number;
  grantedCredits: number;
  spentCredits: number;
}

export interface CreditJobKey {
  businessId: string;
  channel: string;
  feature: string;
  requestKey: string;
}

export interface ReserveCreditInput extends CreditJobKey {
  actorId: string;
  maxCredits: number;
  priceVersion: string;
  requestFingerprint?: string;
  priceSnapshot?: Prisma.InputJsonValue;
}

export interface SettleCreditInput {
  businessId: string;
  jobId: string;
  status: 'succeeded' | 'failed';
  credits: number;
  deliveredUnits?: number;
  result?: Prisma.InputJsonValue;
}

export interface GrantCreditInput {
  businessId: string;
  actorId: string;
  credits: number;
  reason: string;
  requestKey: string;
}

export interface CreditCostInput {
  businessId: string;
  jobId: string;
  attemptKey: string;
  provider: string;
  payer: string;
  source: string;
  status: 'reported' | 'estimated' | 'unknown' | 'zero';
  costMicros?: number | null;
  currency?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  units?: number | null;
}

export interface CancelCreditInput {
  businessId: string;
  jobId: string;
  actorId: string;
  reason: string;
  olderThan?: Date;
}

type Tx = Prisma.TransactionClient;
type CreditDb = PrismaClient | Tx;
const balanceFields = {
  businessId: true,
  availableCredits: true,
  heldCredits: true,
  grantedCredits: true,
  spentCredits: true,
} as const;

function label(value: string, name: string, max = 200) {
  const data = typeof value === 'string' ? value.trim() : '';
  if (!data || data.length > max || /\p{Cc}/u.test(data)) {
    throw new AiCreditError('INVALID_ARGUMENT', `${name} must be between 1 and ${max} characters.`);
  }
  return data;
}

function units(value: number, name: string, min = 0, max = MAX_INT) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AiCreditError('INVALID_ARGUMENT', `${name} must be a whole number between ${min} and ${max}.`);
  }
  return value;
}

function optionalUnits(value: number | null | undefined, name: string) {
  return value == null ? null : units(value, name);
}

function normalizedJson(
  value: Prisma.InputJsonValue | undefined,
  name: string,
): Prisma.InputJsonValue | null {
  if (value == null) return null;
  try {
    const encoded = JSON.stringify(value);
    if (!encoded || Buffer.byteLength(encoded, 'utf8') > MAX_JSON_BYTES) throw new Error('Invalid size');
    return JSON.parse(encoded) as Prisma.InputJsonValue | null;
  } catch {
    throw new AiCreditError('INVALID_ARGUMENT', `${name} must be JSON of at most 1 MiB.`);
  }
}

function sameJson(first: unknown, second: unknown) {
  return stableJson(first) === stableJson(second);
}

function zeroBalance(businessId: string): AiCreditBalance {
  return { businessId, availableCredits: 0, heldCredits: 0, grantedCredits: 0, spentCredits: 0 };
}

async function balance(db: CreditDb, businessId: string): Promise<AiCreditBalance> {
  return (
    (await db.aiCreditAccount.findUnique({ where: { businessId }, select: balanceFields })) ??
    zeroBalance(businessId)
  );
}

async function requireBusiness(db: CreditDb, businessId: string) {
  const business = await db.business.findUnique({ where: { id: businessId }, select: { id: true } });
  if (!business) throw new AiCreditError('NOT_FOUND', 'Business not found.');
}

type RequestIdentity = Pick<CreditJobKey, 'businessId' | 'feature' | 'requestKey'>;

function requestFields(input: RequestIdentity) {
  return {
    businessId: label(input.businessId, 'Business ID'),
    requestKey: label(input.requestKey, 'Request key'),
  };
}

async function scopedJob(db: CreditDb, businessId: string, jobId: string) {
  const job = await db.aiCreditJob.findUnique({ where: { businessId_id: { businessId, id: jobId } } });
  if (!job) throw new AiCreditError('NOT_FOUND', 'AI credit job not found in this business.');
  return job;
}

function movementCursor(cursor?: string) {
  if (cursor === undefined) return null;
  try {
    if (!/^[A-Za-z0-9_-]{1,600}$/.test(cursor)) throw new Error('Invalid cursor encoding');
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      id?: unknown;
      at?: unknown;
    };
    if (typeof parsed.id !== 'string' || typeof parsed.at !== 'string')
      throw new Error('Invalid cursor fields');
    const createdAt = new Date(parsed.at);
    if (
      Number.isNaN(createdAt.valueOf()) ||
      createdAt.toISOString() !== parsed.at ||
      parsed.id.length < 1 ||
      parsed.id.length > 200
    ) {
      throw new Error('Invalid cursor fields');
    }
    return { id: parsed.id, createdAt };
  } catch {
    throw new AiCreditError('INVALID_ARGUMENT', 'Invalid activity cursor. Start again without a cursor.');
  }
}

function writeConflict(error: unknown) {
  if (!(error instanceof Error)) return false;
  const code = 'code' in error ? error.code : null;
  return (
    code === 'P2034' ||
    code === 'P2028' ||
    code === 'P1008' ||
    /\bSQLITE_(?:BUSY|LOCKED)\b|database (?:table )?is locked/i.test(error.message)
  );
}

function costAttributes(input: CreditCostInput) {
  if (!['reported', 'estimated', 'unknown', 'zero'].includes(input.status)) {
    throw new AiCreditError('INVALID_ARGUMENT', 'Choose a supported cost status.');
  }
  let costMicros = optionalUnits(input.costMicros, 'Cost in micros');
  const currency = input.currency == null ? null : label(input.currency, 'Currency', 3);
  if (currency && !/^[A-Z]{3}$/.test(currency))
    throw new AiCreditError('INVALID_ARGUMENT', 'Use an uppercase three-letter currency code.');
  if (input.status === 'zero') {
    if (costMicros !== null && costMicros !== 0)
      throw new AiCreditError('INVALID_ARGUMENT', 'A zero cost observation cannot carry a positive amount.');
    costMicros = 0;
  } else if (input.status === 'unknown') {
    if (costMicros !== null)
      throw new AiCreditError('INVALID_ARGUMENT', 'An unknown supplier cost has no quoted amount.');
  } else if (costMicros === null || !currency) {
    throw new AiCreditError(
      'INVALID_ARGUMENT',
      'Provide an amount and currency for a reported or estimated supplier cost.',
    );
  }
  return {
    provider: label(input.provider, 'Provider', 120),
    payer: label(input.payer, 'Payer', 120),
    source: label(input.source, 'Source', 120),
    status: input.status,
    costMicros,
    currency,
    model: input.model == null ? null : label(input.model, 'Model'),
    inputTokens: optionalUnits(input.inputTokens, 'Input tokens'),
    outputTokens: optionalUnits(input.outputTokens, 'Output tokens'),
    cachedInputTokens: optionalUnits(input.cachedInputTokens, 'Cached input tokens'),
    reasoningTokens: optionalUnits(input.reasoningTokens, 'Reasoning tokens'),
    units: optionalUnits(input.units, 'Supplier units'),
  };
}

function sameCost(saved: AiCreditCost, values: ReturnType<typeof costAttributes>) {
  return Object.entries(values).every(([key, value]) => saved[key as keyof typeof values] === value);
}

type Settlement = {
  chargedCredits: number;
  status: 'succeeded' | 'failed';
  deliveredUnits: number | null;
  result: Prisma.InputJsonValue | null;
  resolution?: { actorId: string; reason: string };
};

async function finish(tx: Tx, job: AiCreditJob, settlement: Settlement) {
  const { businessId, id: jobId, maxCredits } = job;
  const { chargedCredits, status, deliveredUnits, result, resolution } = settlement;
  const release = maxCredits - chargedCredits;
  const now = new Date();
  const actorId = resolution?.actorId ?? job.actorId;
  const reason = resolution?.reason ?? null;
  const changed = await tx.aiCreditJob.updateMany({
    where: { businessId, id: jobId, status: 'pending' },
    data: {
      status,
      chargedCredits,
      deliveredUnits,
      result: result ?? Prisma.DbNull,
      settledAt: now,
      resolvedBy: resolution?.actorId ?? null,
      resolutionReason: reason,
    },
  });
  if (changed.count !== 1)
    throw new AiCreditError('CONFLICT', 'This credit job already has a terminal result.');
  if (maxCredits > 0) {
    const account = await tx.aiCreditAccount.updateMany({
      where: { businessId, heldCredits: { gte: maxCredits } },
      data: {
        heldCredits: { decrement: maxCredits },
        availableCredits: { increment: release },
        spentCredits: { increment: chargedCredits },
      },
    });
    if (account.count !== 1)
      throw new AiCreditError('UNAVAILABLE', 'The credit reservation could not be reconciled.');
  }
  await tx.aiCreditMovement.create({
    data: {
      businessId,
      jobId,
      kind: 'settle',
      credits: chargedCredits,
      availableDelta: 0,
      heldDelta: -chargedCredits,
      actorId,
      reason,
      createdAt: now,
    },
  });
  if (release > 0) {
    await tx.aiCreditMovement.create({
      data: {
        businessId,
        jobId,
        kind: 'release',
        credits: release,
        availableDelta: release,
        heldDelta: -release,
        actorId,
        reason,
        createdAt: now,
      },
    });
  }
  return {
    job: await scopedJob(tx, businessId, jobId),
    balance: await balance(tx, businessId),
    created: true,
  };
}

/** Durable retail credit accounting. Supplier observations have no effect on retail credits. */
export class AiCreditService {
  constructor(private readonly prisma: PrismaClient) {}

  private async write<T>(businessId: string, action: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      try {
        return await this.prisma.$transaction(
          async (tx) => {
            // Acquire SQLite's write lock before reading idempotency, jobs, or balances.
            await tx.$executeRaw`INSERT INTO "AiCreditAccount" ("businessId", "updatedAt")
            SELECT "id", ${new Date()} FROM "Business" WHERE "id" = ${businessId}
            ON CONFLICT ("businessId") DO NOTHING`;
            await requireBusiness(tx, businessId);
            return action(tx);
          },
          { timeout: 15_000 },
        );
      } catch (error) {
        if (!writeConflict(error)) throw error;
        if (attempt === MAX_WRITE_ATTEMPTS - 1) break;
        await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt + Math.random() * 15));
      }
    }
    throw new AiCreditError('UNAVAILABLE', 'The credit ledger is busy. Retry with the same request key.');
  }

  async getBalance(rawBusinessId: string) {
    const businessId = label(rawBusinessId, 'Business ID');
    await requireBusiness(this.prisma, businessId);
    return balance(this.prisma, businessId);
  }

  async listActivity(rawBusinessId: string, input: { limit?: number; cursor?: string } = {}) {
    const businessId = label(rawBusinessId, 'Business ID');
    const limit = units(input.limit ?? 25, 'Activity limit', 1, 100);
    const cursor = movementCursor(input.cursor);
    await requireBusiness(this.prisma, businessId);
    const rows = await this.prisma.aiCreditMovement.findMany({
      where: {
        businessId,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const movements = rows.slice(0, limit);
    const last = movements.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? Buffer.from(JSON.stringify({ id: last.id, at: last.createdAt.toISOString() })).toString('base64url')
        : null;
    return { movements, nextCursor };
  }

  async getJob(businessId: string, jobId: string) {
    return scopedJob(this.prisma, label(businessId, 'Business ID'), label(jobId, 'Job ID'));
  }

  async findJobByRequest(input: RequestIdentity & { channel?: string }) {
    return this.prisma.aiCreditJob.findUnique({
      where: { businessId_requestKey: requestFields(input) },
    });
  }

  async grant(input: GrantCreditInput) {
    const businessId = label(input.businessId, 'Business ID');
    const actorId = label(input.actorId, 'Actor ID');
    const requestKey = label(input.requestKey, 'Request key');
    const reason = label(input.reason, 'Reason', 500);
    const credits = units(input.credits, 'Grant amount', 1);
    return this.write(businessId, async (tx) => {
      const existing = await tx.aiCreditMovement.findUnique({
        where: { businessId_kind_requestKey: { businessId, kind: 'grant', requestKey } },
      });
      if (existing) {
        if (existing.actorId !== actorId || existing.credits !== credits || existing.reason !== reason) {
          throw new AiCreditError('CONFLICT', 'This grant request key was used with different details.');
        }
        return { movement: existing, balance: await balance(tx, businessId), created: false };
      }
      const changed = await tx.aiCreditAccount.updateMany({
        where: { businessId, grantedCredits: { lte: MAX_INT - credits } },
        data: { grantedCredits: { increment: credits }, availableCredits: { increment: credits } },
      });
      if (changed.count !== 1)
        throw new AiCreditError('INVALID_ARGUMENT', 'This grant would exceed the credit ledger limit.');
      const movement = await tx.aiCreditMovement.create({
        data: {
          businessId,
          kind: 'grant',
          credits,
          availableDelta: credits,
          heldDelta: 0,
          actorId,
          reason,
          requestKey,
          createdAt: new Date(),
        },
      });
      return { movement, balance: await balance(tx, businessId), created: true };
    });
  }

  async reserve(input: ReserveCreditInput) {
    const key = requestFields(input);
    const { businessId } = key;
    const feature = label(input.feature, 'Feature', 120);
    const actorId = label(input.actorId, 'Actor ID');
    const channel = label(input.channel, 'Channel', 120);
    const maxCredits = units(input.maxCredits, 'Maximum credits');
    const priceVersion = label(input.priceVersion, 'Price version');
    const requestFingerprint =
      input.requestFingerprint === undefined
        ? null
        : label(input.requestFingerprint, 'Request fingerprint', 256);
    const priceSnapshot = normalizedJson(input.priceSnapshot, 'Price snapshot');
    return this.write(businessId, async (tx) => {
      const existing = await tx.aiCreditJob.findUnique({ where: { businessId_requestKey: key } });
      if (existing) {
        if (
          existing.actorId !== actorId ||
          existing.feature !== feature ||
          existing.maxCredits !== maxCredits ||
          existing.priceVersion !== priceVersion ||
          existing.requestFingerprint !== requestFingerprint ||
          !sameJson(existing.priceSnapshot, priceSnapshot)
        ) {
          throw new AiCreditError(
            'CONFLICT',
            'This request key already has a different actor, request or price.',
          );
        }
        return { job: existing, balance: await balance(tx, businessId), created: false };
      }
      if (maxCredits > 0) {
        const account = await tx.aiCreditAccount.updateMany({
          where: { businessId, availableCredits: { gte: maxCredits } },
          data: { availableCredits: { decrement: maxCredits }, heldCredits: { increment: maxCredits } },
        });
        if (account.count !== 1)
          throw new AiCreditError(
            'INSUFFICIENT_CREDITS',
            'The business does not have enough available AI credits.',
          );
      }
      const now = new Date();
      const job = await tx.aiCreditJob.create({
        data: {
          ...key,
          feature,
          actorId,
          channel,
          maxCredits,
          priceVersion,
          priceSnapshot: priceSnapshot ?? Prisma.DbNull,
          requestFingerprint,
          createdAt: now,
        },
      });
      await tx.aiCreditMovement.create({
        data: {
          businessId,
          jobId: job.id,
          kind: 'hold',
          credits: maxCredits,
          availableDelta: -maxCredits,
          heldDelta: maxCredits,
          actorId,
          createdAt: now,
        },
      });
      return { job, balance: await balance(tx, businessId), created: true };
    });
  }

  async settle(input: SettleCreditInput) {
    const businessId = label(input.businessId, 'Business ID');
    const jobId = label(input.jobId, 'Job ID');
    const chargedCredits = units(input.credits, 'Charged credits');
    const deliveredUnits = optionalUnits(input.deliveredUnits, 'Delivered units');
    const result = normalizedJson(input.result, 'Job result');
    const { status } = input;
    if (status !== 'succeeded' && status !== 'failed')
      throw new AiCreditError('INVALID_ARGUMENT', 'Choose a terminal job status.');
    if (status === 'failed' && chargedCredits !== 0)
      throw new AiCreditError('INVALID_ARGUMENT', 'Failed jobs cannot charge retail credits.');
    return this.write(businessId, async (tx) => {
      const job = await scopedJob(tx, businessId, jobId);
      if (job.status !== 'pending') {
        if (
          job.status !== status ||
          job.chargedCredits !== chargedCredits ||
          job.deliveredUnits !== deliveredUnits ||
          !sameJson(job.result, result)
        ) {
          throw new AiCreditError('CONFLICT', 'This credit job already has a different final settlement.');
        }
        return { job, balance: await balance(tx, businessId), created: false };
      }
      if (chargedCredits > job.maxCredits)
        throw new AiCreditError('CONFLICT', 'The charge exceeds the confirmed reservation.');
      return finish(tx, job, { chargedCredits, deliveredUnits, result, status });
    });
  }

  async cancelPending(input: CancelCreditInput) {
    return this.resolvePending(input, null);
  }

  async reconcileDelivered(input: CancelCreditInput & { deliveredUnits: number }) {
    return this.resolvePending(input, units(input.deliveredUnits, 'Verified units', 1));
  }

  private async resolvePending(input: CancelCreditInput, deliveredUnits: number | null) {
    const businessId = label(input.businessId, 'Business ID');
    const jobId = label(input.jobId, 'Job ID');
    const actorId = label(input.actorId, 'Resolution actor ID');
    const reason = label(input.reason, 'Resolution reason', 500);
    const cutoff = input.olderThan;
    if (cutoff && (!(cutoff instanceof Date) || !Number.isFinite(cutoff.valueOf()))) {
      throw new AiCreditError('INVALID_ARGUMENT', 'Use a valid reconciliation cutoff.');
    }
    return this.write(businessId, async (tx) => {
      const job = await scopedJob(tx, businessId, jobId);
      if (job.status !== 'pending') return { job, balance: await balance(tx, businessId), created: false };
      if (cutoff && job.createdAt >= cutoff)
        throw new AiCreditError('CONFLICT', 'This reservation is still within the reconciliation window.');
      if (deliveredUnits !== null) {
        const price = job.priceSnapshot;
        if (
          !price ||
          typeof price !== 'object' ||
          Array.isArray(price) ||
          typeof price.requestedUnits !== 'number' ||
          !Number.isSafeInteger(price.requestedUnits) ||
          deliveredUnits > price.requestedUnits ||
          (price.mode !== 'pilot' && price.mode !== 'shadow')
        )
          throw new AiCreditError('CONFLICT', 'Verified units do not match the original price snapshot.');
        const perUnit = price.mode === 'shadow' ? 0 : price.creditsPerUnit;
        if (
          typeof perUnit !== 'number' ||
          !Number.isSafeInteger(perUnit) ||
          perUnit < 0 ||
          perUnit * deliveredUnits > job.maxCredits
        )
          throw new AiCreditError(
            'CONFLICT',
            'The original price cannot be reconciled within the credit hold.',
          );
        return finish(tx, job, {
          chargedCredits: perUnit * deliveredUnits,
          deliveredUnits,
          result: { evidenceIncomplete: true },
          status: 'succeeded',
          resolution: { actorId, reason },
        });
      }
      return finish(tx, job, {
        chargedCredits: 0,
        deliveredUnits: null,
        result: null,
        status: 'failed',
        resolution: { actorId, reason },
      });
    });
  }

  async recordCost(input: CreditCostInput) {
    const businessId = label(input.businessId, 'Business ID');
    const jobId = label(input.jobId, 'Job ID');
    const attemptKey = label(input.attemptKey, 'Attempt key');
    const data = costAttributes(input);
    return this.write(businessId, async (tx) => {
      await scopedJob(tx, businessId, jobId);
      const key = { businessId, jobId, attemptKey };
      const existing = await tx.aiCreditCost.findUnique({ where: { businessId_jobId_attemptKey: key } });
      if (existing) {
        if (!sameCost(existing, data))
          throw new AiCreditError(
            'CONFLICT',
            'This supplier attempt was already recorded with different details.',
          );
        return { cost: existing, created: false };
      }
      const cost = await tx.aiCreditCost.create({ data: { ...key, ...data, createdAt: new Date() } });
      return { cost, created: true };
    });
  }
}
