import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { PrismaClient } from '../../lib/prisma';
import { postgresTestDatabase } from '../../test/postgres';
import { AiCreditService } from './service';

let fixture: Awaited<ReturnType<typeof postgresTestDatabase>>;
let prisma: PrismaClient;
let competingClient: PrismaClient;
let ledger: AiCreditService;
let concurrent: AiCreditService;

async function business(name: string) {
  const user = await prisma.user.create({
    data: { email: `${name}@example.test`, passwordHash: 'unused-test-password' },
  });
  const row = await prisma.business.create({ data: { name, userId: user.id } });
  return { businessId: row.id, actorId: user.id };
}

beforeAll(async () => {
  fixture = await postgresTestDatabase();
  prisma = fixture.prisma;
  competingClient = fixture.connect();
  ledger = new AiCreditService(prisma);
  concurrent = new AiCreditService(competingClient);
});

afterAll(async () => {
  await fixture?.close();
});

test('concurrent grants and cross-channel reservations replay once with an immutable quote', async () => {
  const tenant = await business('replay');
  const award = { ...tenant, credits: 100, reason: 'Pilot allowance', requestKey: 'pilot-grant' };
  const grants = await Promise.all([ledger.grant(award), concurrent.grant(award)]);
  expect(grants.filter(({ created }) => created)).toHaveLength(1);
  expect(grants[0]?.movement.id).toBe(grants[1]?.movement.id);
  expect(await ledger.grant({ ...award, credits: 99 }).catch((error: unknown) => error)).toMatchObject({
    code: 'CONFLICT',
  });
  const request = {
    ...tenant,
    feature: 'assistant',
    channel: 'mcp',
    requestKey: 'same-run',
    maxCredits: 75,
    priceVersion: 'v1',
    requestFingerprint: 'canonical-request',
    priceSnapshot: { work_units: 1, price: { retail: 10 } },
  };
  const reservations = await Promise.all([
    ledger.reserve(request),
    concurrent.reserve({
      ...request,
      channel: 'web',
      priceSnapshot: { price: { retail: 10 }, work_units: 1 },
    }),
  ]);
  expect(reservations.filter(({ created }) => created)).toHaveLength(1);
  const first = reservations.find(({ created }) => created)!;
  expect(reservations.every(({ job }) => job.id === first.job.id && job.channel === first.job.channel)).toBe(
    true,
  );
  expect(await ledger.findJobByRequest({ ...request, channel: 'different-client' })).toMatchObject({
    id: first.job.id,
  });
  expect(await ledger.getBalance(tenant.businessId)).toMatchObject({
    availableCredits: 25,
    heldCredits: 75,
    spentCredits: 0,
  });
  expect(
    await ledger
      .reserve({ ...request, requestFingerprint: 'different-payload' })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: 'CONFLICT' });
  expect(
    await ledger.reserve({ ...request, feature: 'different-tier' }).catch((error: unknown) => error),
  ).toMatchObject({
    code: 'CONFLICT',
  });
  const close = {
    businessId: tenant.businessId,
    jobId: first.job.id,
    status: 'succeeded' as const,
    credits: 20,
    deliveredUnits: 1,
    result: { run_id: 'result', completed: true },
  };
  expect(await ledger.settle({ ...close, credits: 76 }).catch((error: unknown) => error)).toMatchObject({
    code: 'CONFLICT',
  });
  const settlements = await Promise.all([
    ledger.settle(close),
    concurrent.settle({ ...close, result: { completed: true, run_id: 'result' } }),
  ]);
  expect(settlements.filter(({ created }) => created)).toHaveLength(1);
  expect(settlements[0]?.balance).toMatchObject({
    grantedCredits: 100,
    availableCredits: 80,
    heldCredits: 0,
    spentCredits: 20,
  });
  expect(await ledger.settle({ ...close, credits: 21 }).catch((error: unknown) => error)).toMatchObject({
    code: 'CONFLICT',
  });
  expect(
    await prisma.aiCreditMovement.count({ where: { businessId: tenant.businessId, jobId: first.job.id } }),
  ).toBe(3);
});

test('distinct concurrent reservations compete for a bounded available balance', async () => {
  const tenant = await business('bounded');
  await ledger.grant({ ...tenant, credits: 80, reason: 'Pilot', requestKey: 'grant' });
  const base = { ...tenant, feature: 'assistant', channel: 'mcp', maxCredits: 60, priceVersion: 'v1' };
  const results = await Promise.allSettled([
    ledger.reserve({ ...base, requestKey: 'one' }),
    concurrent.reserve({ ...base, requestKey: 'two' }),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find((result) => result.status === 'rejected');
  expect(rejected).toMatchObject({ reason: { code: 'INSUFFICIENT_CREDITS' } });
  expect(await ledger.getBalance(tenant.businessId)).toMatchObject({
    grantedCredits: 80,
    availableCredits: 20,
    heldCredits: 60,
    spentCredits: 0,
  });
  expect(await prisma.aiCreditJob.count({ where: { businessId: tenant.businessId } })).toBe(1);
});

test('failure releases the entire hold and operator reconciliation preserves the original receipt', async () => {
  const tenant = await business('reconciliation');
  await ledger.grant({ ...tenant, credits: 40, reason: 'Pilot allowance', requestKey: 'grant' });
  const reserved = await ledger.reserve({
    ...tenant,
    channel: 'api',
    feature: 'assistant',
    requestKey: 'cancel',
    maxCredits: 40,
    priceVersion: 'v1',
  });
  expect(
    await ledger
      .settle({ businessId: tenant.businessId, jobId: reserved.job.id, status: 'failed', credits: 1 })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: 'INVALID_ARGUMENT' });
  const command = {
    ...tenant,
    jobId: reserved.job.id,
    actorId: 'credit-operator',
    reason: 'Provider attempt verified incomplete',
  };
  expect(
    await ledger
      .cancelPending({ ...command, olderThan: reserved.job.createdAt })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: 'CONFLICT' });
  const result = await ledger.cancelPending({
    ...command,
    olderThan: new Date(reserved.job.createdAt.getTime() + 1),
  });
  expect(result).toMatchObject({
    created: true,
    job: {
      status: 'failed',
      chargedCredits: 0,
      resolvedBy: 'credit-operator',
      resolutionReason: command.reason,
    },
    balance: { availableCredits: 40, heldCredits: 0, spentCredits: 0 },
  });
  expect(await ledger.cancelPending({ ...command, reason: 'Second operator attempt' })).toMatchObject({
    created: false,
    job: { resolutionReason: command.reason },
  });
  expect(
    await ledger
      .settle({
        businessId: tenant.businessId,
        jobId: reserved.job.id,
        status: 'succeeded',
        credits: 40,
      })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: 'CONFLICT' });
  expect(
    await prisma.aiCreditMovement.findFirst({ where: { jobId: reserved.job.id, kind: 'release' } }),
  ).toMatchObject({ actorId: 'credit-operator', reason: command.reason, credits: 40 });
});

test('manual recovery settles verified output at its original quote and releases unused credits', async () => {
  const tenant = await business('delivered-reconciliation');
  await ledger.grant({ ...tenant, credits: 60, reason: 'Pilot allowance', requestKey: 'grant' });
  const { job } = await ledger.reserve({
    ...tenant,
    channel: 'mcp',
    feature: 'image_1k',
    requestKey: 'images',
    maxCredits: 30,
    priceVersion: 'original-quote',
    priceSnapshot: { mode: 'pilot', requestedUnits: 3, creditsPerUnit: 10 },
  });
  const resolution = {
    businessId: tenant.businessId,
    jobId: job.id,
    actorId: 'credit-operator',
    reason: 'Verified two assets',
  };
  expect(
    await ledger.reconcileDelivered({ ...resolution, deliveredUnits: 4 }).catch((error: unknown) => error),
  ).toMatchObject({
    code: 'CONFLICT',
  });
  const completed = await ledger.reconcileDelivered({ ...resolution, deliveredUnits: 2 });
  expect(completed).toMatchObject({
    job: {
      chargedCredits: 20,
      deliveredUnits: 2,
      priceVersion: 'original-quote',
      status: 'succeeded',
      resolvedBy: resolution.actorId,
    },
    balance: { availableCredits: 40, heldCredits: 0, spentCredits: 20 },
  });
  expect(await ledger.cancelPending(resolution)).toMatchObject({
    created: false,
    job: { chargedCredits: 20 },
  });
});

test('supplier evidence is tenant-scoped, per-attempt and independent of retail balance', async () => {
  const tenant = await business('supplier-observation');
  const foreign = await business('other-observation');
  expect(await ledger.getBalance(tenant.businessId)).toMatchObject({ availableCredits: 0, spentCredits: 0 });
  const { job } = await ledger.reserve({
    ...tenant,
    channel: 'api',
    feature: 'observation',
    requestKey: 'observed',
    maxCredits: 0,
    priceVersion: 'observation-v1',
  });
  const input = {
    businessId: tenant.businessId,
    jobId: job.id,
    attemptKey: 'attempt-1',
    provider: 'google',
    payer: 'platform',
    source: 'provider_usage',
    status: 'reported' as const,
    currency: 'USD',
    costMicros: 450,
    cachedInputTokens: 30,
    reasoningTokens: 5,
  };
  const receipts = await Promise.all([ledger.recordCost(input), concurrent.recordCost(input)]);
  expect(receipts.filter(({ created }) => created)).toHaveLength(1);
  expect(receipts[0]?.cost).toMatchObject({ cachedInputTokens: 30, reasoningTokens: 5, costMicros: 450 });
  expect(
    await ledger.recordCost({ ...input, costMicros: 300 }).catch((error: unknown) => error),
  ).toMatchObject({ code: 'CONFLICT' });
  expect(
    await ledger.recordCost({ ...input, businessId: foreign.businessId }).catch((error: unknown) => error),
  ).toMatchObject({
    code: 'NOT_FOUND',
  });
  expect(await ledger.getJob(foreign.businessId, job.id).catch((error: unknown) => error)).toMatchObject({
    code: 'NOT_FOUND',
  });
  const zero = await ledger.recordCost({
    ...input,
    attemptKey: 'attempt-2',
    status: 'zero',
    costMicros: null,
    currency: null,
  });
  expect(zero.cost.costMicros).toBe(0);
  expect(
    await ledger
      .recordCost({ ...input, attemptKey: 'attempt-3', status: 'unknown' })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(
    await ledger.settle({ businessId: tenant.businessId, jobId: job.id, status: 'failed', credits: 0 }),
  ).toMatchObject({ balance: { availableCredits: 0, spentCredits: 0 } });
});

test('activity cursor preserves business boundaries and rejects malformed input', async () => {
  const tenant = await business('credit-history');
  const foreign = await business('foreign-history');
  const grant = { ...tenant, credits: 5, reason: 'Pilot allowance' };
  await ledger.grant({ ...grant, requestKey: 'one' });
  await ledger.grant({ ...grant, requestKey: 'two' });
  await ledger.grant({ ...foreign, credits: 5, reason: 'Pilot allowance', requestKey: 'one' });
  const first = await ledger.listActivity(tenant.businessId, { limit: 1 });
  expect(first.movements).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const second = await ledger.listActivity(tenant.businessId, { limit: 1, cursor: first.nextCursor! });
  expect(second.movements).toHaveLength(1);
  expect(second.movements[0]?.id).not.toBe(first.movements[0]?.id);
  expect(second.movements[0]?.businessId).toBe(tenant.businessId);
  expect(second.nextCursor).toBeNull();
  expect(
    await ledger.listActivity(tenant.businessId, { cursor: 'invalid:' }).catch((error: unknown) => error),
  ).toMatchObject({
    code: 'INVALID_ARGUMENT',
  });
});
