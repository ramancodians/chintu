import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPrismaClient, type PrismaClient } from '../../lib/prisma';
import {
  fingerprintAiCreditRequest,
  getAiCreditMeter,
  recordAiSupplierCost,
  withAiCredits,
} from './metering';
import { AI_CREDIT_FEATURES as feature, createAiCreditPricePolicy } from './pricing';
import { AiCreditService } from './service';

let prisma: PrismaClient;
let service: AiCreditService;

function pilot(businessId: string, rate = 4, version = 'approved-fixture-v1') {
  return createAiCreditPricePolicy({
    D10_LITE_AI_CREDIT_MODE: 'pilot',
    D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS: businessId,
    D10_LITE_AI_CREDIT_RATE_CARD: JSON.stringify({
      version,
      rates: { image_1k: rate, profile_refresh: 2, ivr_audio: 2 },
    }),
  });
}

async function business(name: string, balance = 0) {
  const user = await prisma.user.create({
    data: { email: `${name}@example.test`, passwordHash: 'table-fixture' },
  });
  const row = await prisma.business.create({ data: { name, userId: user.id } });
  const identity = { businessId: row.id, actorId: user.id };
  if (balance > 0)
    await service.grant({
      ...identity,
      credits: balance,
      reason: 'Pilot allowance fixture',
      requestKey: 'metering-test-grant',
    });
  return identity;
}

beforeAll(async () => {
  const uri = `file:${encodeURIComponent(`file:metering-${randomUUID()}?mode=memory&cache=shared`)}`;
  prisma = createPrismaClient(uri);
  service = new AiCreditService(prisma);
  for (const name of ['20261120094952_init', '20261121120000_ai_credits']) {
    const sql = await readFile(
      new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url),
      'utf8',
    );
    for (const statement of sql.split(';')) if (statement.trim()) await prisma.$executeRawUnsafe(statement);
  }
});

afterAll(async () => {
  await prisma?.$disconnect();
});

test('shadow defaults to zero retail and only an explicit cohort can use approved pilot rates', () => {
  const businessId = 'pilot-org';
  expect(
    createAiCreditPricePolicy({}).quote({ businessId, feature: feature.IMAGE_1K, requestedUnits: 4 }),
  ).toMatchObject({ mode: 'shadow', maxCredits: 0, estimatedCredits: null });
  const policy = pilot(businessId);
  expect(policy.quote({ businessId, feature: feature.IMAGE_1K, requestedUnits: 4 })).toMatchObject({
    mode: 'pilot',
    maxCredits: 16,
    estimatedCredits: 16,
  });
  expect(
    policy.quote({ businessId: 'another-org', feature: feature.IMAGE_1K, requestedUnits: 4 }),
  ).toMatchObject({ mode: 'shadow', maxCredits: 0, estimatedCredits: 16 });
  expect(policy.quote({ businessId, feature: feature.PROFILE_REFRESH })).toMatchObject({
    mode: 'shadow',
    maxCredits: 0,
    estimatedCredits: 2,
  });
  expect(policy.quote({ businessId, feature: feature.ASSISTANT_TEXT })).toMatchObject({
    status: 'unavailable',
    reason: 'RATE_UNAVAILABLE',
    maxCredits: 0,
  });
  expect(policy.quote({ businessId, feature: feature.LIVE_CALL })).toMatchObject({
    status: 'unavailable',
    reason: 'FEATURE_UNAVAILABLE',
  });
  expect(() => policy.quote({ businessId, feature: feature.IMAGE_1K, requestedUnits: 5 })).toThrow();
  expect(() => policy.quote({ businessId, feature: feature.IVR_AUDIO, requestedUnits: 14 })).toThrow();
  expect(() => createAiCreditPricePolicy({ D10_LITE_AI_CREDIT_MODE: 'pilot' })).toThrow();
  expect(() =>
    createAiCreditPricePolicy({ D10_LITE_AI_CREDIT_RATE_CARD: '{"version":"v1","rates":{"image_1k":1.5}}' }),
  ).toThrow();
});

test('shadow records opaque retries and observed supplier components without a retail debit or payload', async () => {
  const identity = await business('credit-shadow');
  const requestKey = 'owner-trace-key';
  const sensitive = 'Fixture-private-prompt or reply';
  const requestFingerprint = fingerprintAiCreditRequest('fixture-secret', {
    messages: [sensitive],
    revision: 1,
  });
  expect(requestFingerprint).toEqual(
    fingerprintAiCreditRequest('fixture-secret', { revision: 1, messages: [sensitive] }),
  );
  const evidence = {
    attemptKey: 'provider-observation-123',
    provider: 'google',
    payer: 'd10',
    source: 'usage_report',
    status: 'unknown',
    inputTokens: 200,
    outputTokens: 50,
    cachedInputTokens: 25,
    reasoningTokens: 12,
  } as const;
  const result = await withAiCredits({
    ...identity,
    service,
    policy: createAiCreditPricePolicy({}),
    feature: feature.ASSISTANT_TEXT,
    channel: 'web',
    requestKey,
    requestFingerprint,
    execute: async (meter) => {
      expect(getAiCreditMeter()).toBe(meter ?? undefined);
      expect(await recordAiSupplierCost(evidence)).toBe('recorded');
      expect(await recordAiSupplierCost(evidence, meter)).toBe('duplicate');
      return { value: { content: sensitive }, resultRef: { kind: 'assistant_run', ids: ['fixture_run'] } };
    },
  });
  expect(result).toMatchObject({
    status: 'executed',
    value: { content: sensitive },
    job: { status: 'succeeded', maxCredits: 0, chargedCredits: 0, evidenceIncomplete: false },
  });
  const job = await prisma.aiCreditJob.findFirstOrThrow({ where: { businessId: identity.businessId } });
  const costs = await prisma.aiCreditCost.findMany({ where: { jobId: job.id } });
  expect(costs).toHaveLength(1);
  expect(costs[0]).toMatchObject({
    status: 'unknown',
    costMicros: null,
    cachedInputTokens: 25,
    reasoningTokens: 12,
  });
  expect(JSON.stringify({ job, costs })).not.toContain(sensitive);
  expect(job.requestKey).not.toBe(requestKey);
  expect(costs[0]?.attemptKey).not.toBe(evidence.attemptKey);
});

test('pilot holds the approved maximum, charges partial output and replays saved pricing across clients', async () => {
  const identity = await business('credit-partial', 20);
  const policy = pilot(identity.businessId);
  const requestKey = 'partial-batch-key';
  const requestFingerprint = fingerprintAiCreditRequest('fixture-secret', {
    purpose: 'Fixture campaign',
    count: 3,
  });
  const request = {
    ...identity,
    service,
    policy,
    feature: feature.IMAGE_1K,
    channel: 'mcp',
    requestKey,
    requestFingerprint,
    requestedUnits: 3,
    authorizedMaxCredits: 12,
  };
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const first = withAiCredits({
    ...request,
    execute: async () => {
      start.resolve();
      await finish.promise;
      expect(
        await recordAiSupplierCost({
          attemptKey: 'estimate-a',
          provider: 'google',
          payer: 'd10',
          source: 'usage_estimate',
          status: 'estimated',
          costMicros: 500,
          currency: 'USD',
          units: 2,
        }),
      ).toBe('recorded');
      return {
        value: { ownerCopy: 'Two images ready' },
        deliveredUnits: 2,
        resultRef: { kind: 'image_batch', ids: ['image_one', 'image_two'] },
      };
    },
  });
  await start.promise;
  const newerPolicy = pilot(identity.businessId, 10, 'approved-fixture-v2');
  const neverExecute = async () => {
    throw new Error('Would duplicate supplier execution');
  };
  const retry = {
    ...request,
    policy: newerPolicy,
    channel: 'web',
    authorizedMaxCredits: undefined,
    execute: neverExecute,
  };
  try {
    expect(await service.getBalance(identity.businessId)).toMatchObject({
      availableCredits: 8,
      heldCredits: 12,
    });
    expect(await withAiCredits(retry)).toMatchObject({
      status: 'pending',
      reason: 'in_progress',
      job: { maxCredits: 12 },
    });
    await expect(withAiCredits({ ...retry, actorId: 'other-actor' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(withAiCredits({ ...retry, requestedUnits: 2 })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(withAiCredits({ ...retry, requestFingerprint: 'a'.repeat(64) })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  } finally {
    finish.resolve();
  }
  const completed = await first;
  const replay = await withAiCredits(retry);
  expect(await withAiCredits({ ...retry, source: 'mock' })).toEqual(replay);
  expect(completed).toMatchObject({
    status: 'executed',
    job: { maxCredits: 12, chargedCredits: 8, deliveredUnits: 2 },
  });
  expect(replay).toMatchObject({
    status: 'replayed',
    job: {
      id: completed.job?.id,
      priceVersion: completed.job?.priceVersion,
      maxCredits: 12,
      chargedCredits: 8,
    },
    resultRef: { kind: 'image_batch', ids: ['image_one', 'image_two'] },
  });
  expect(await service.getBalance(identity.businessId)).toMatchObject({
    availableCredits: 12,
    heldCredits: 0,
    spentCredits: 8,
  });
});

test('cache and mocks do not reserve, while a new pilot request requires explicit key and maximum approval', async () => {
  const identity = await business('credit-cache');
  const request = {
    ...identity,
    service,
    policy: pilot(identity.businessId),
    feature: feature.IVR_AUDIO,
    channel: 'web',
    execute: async () => ({ value: 'Unexpected generation' }),
  };
  await expect(withAiCredits(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  const exact = { ...request, requestKey: 'voice-mock-key', requestFingerprint: 'b'.repeat(64) };
  await expect(withAiCredits({ ...exact, authorizedMaxCredits: 1 })).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
  });
  await expect(withAiCredits({ ...exact, authorizedMaxCredits: 2 })).rejects.toMatchObject({
    code: 'INSUFFICIENT_CREDITS',
  });
  expect(await withAiCredits({ ...request, useCached: async () => 'Saved clip' })).toMatchObject({
    status: 'executed',
    job: null,
    value: 'Saved clip',
  });
  expect(
    await withAiCredits({
      ...request,
      source: 'mock',
      execute: async () => {
        expect(getAiCreditMeter()).toBeUndefined();
        return { value: 'Fixture mock' };
      },
    }),
  ).toMatchObject({ status: 'executed', job: null });
  expect(await prisma.aiCreditJob.count({ where: { businessId: identity.businessId } })).toBe(0);
});

test('provider failure releases credits, and ambiguous outcomes and settlement errors retain the hold', async () => {
  const identity = await business('credit-ambiguous', 25);
  const request = {
    ...identity,
    service,
    policy: pilot(identity.businessId),
    feature: feature.IMAGE_1K,
    channel: 'mcp',
    requestedUnits: 2,
    authorizedMaxCredits: 8,
  };
  const fail = await withAiCredits({
    ...request,
    requestKey: 'known-failed-key',
    requestFingerprint: 'c'.repeat(64),
    execute: async () => {
      await recordAiSupplierCost({
        attemptKey: 'failed-attempt',
        provider: 'google',
        payer: 'customer',
        source: 'provider_receipt',
        status: 'unknown',
      });
      throw new Error('Provider did not deliver an asset');
    },
  });
  expect(fail).toMatchObject({ status: 'failed', job: { chargedCredits: 0, deliveredUnits: 0 } });
  expect(await service.getBalance(identity.businessId)).toMatchObject({
    heldCredits: 0,
    availableCredits: 25,
  });
  expect(
    await withAiCredits({
      ...request,
      requestKey: 'unknown-failed-key',
      requestFingerprint: 'd'.repeat(64),
      classifyFailure: () => 'uncertain',
      execute: async () => {
        throw new Error('Can’t determine if provider accepted');
      },
    }),
  ).toMatchObject({ status: 'pending', reason: 'uncertain_provider_result' });
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    let settlements = 0;
    const failingSettlement = {
      findJobByRequest: service.findJobByRequest.bind(service),
      reserve: service.reserve.bind(service),
      recordCost: service.recordCost.bind(service),
      settle: async () => {
        settlements += 1;
        throw new Error('Temporary database problem');
      },
    };
    const settled = await withAiCredits({
      ...request,
      service: failingSettlement,
      requestKey: 'settle-outage-key',
      requestFingerprint: 'e'.repeat(64),
      execute: async () => ({ value: 'Asset already saved', deliveredUnits: 1 }),
    });
    expect(settled).toMatchObject({ status: 'pending', reason: 'reconciliation_required' });
    expect(settlements).toBe(1);
  } finally {
    warn.mockRestore();
  }
  expect(await service.getBalance(identity.businessId)).toMatchObject({
    heldCredits: 16,
    availableCredits: 9,
    spentCredits: 0,
  });
});

test('supplier evidence persistence failure leaves the delivered asset usable and persists an evidence gap', async () => {
  const identity = await business('credit-evidence-exception');
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const failingCostService = {
      findJobByRequest: service.findJobByRequest.bind(service),
      reserve: service.reserve.bind(service),
      settle: service.settle.bind(service),
      recordCost: async () => {
        throw new Error('provider receipt value which should never be logged');
      },
    };
    const result = await withAiCredits({
      ...identity,
      service: failingCostService,
      policy: createAiCreditPricePolicy({}),
      feature: feature.IMAGE_1K,
      channel: 'web',
      execute: async () => {
        expect(
          await recordAiSupplierCost({
            attemptKey: 'exception-attempt',
            provider: 'google',
            payer: 'd10',
            source: 'provider_receipt',
            status: 'unknown',
          }),
        ).toBe('unavailable');
        return {
          value: 'Owner can use image',
          resultRef: { kind: 'image_batch', ids: ['https://example.test/private-media-url'] },
        };
      },
    });
    expect(result).toMatchObject({
      status: 'executed',
      value: 'Owner can use image',
      resultRef: null,
      job: { status: 'succeeded', chargedCredits: 0, evidenceIncomplete: true },
    });
    expect(
      (await prisma.aiCreditJob.findFirstOrThrow({ where: { businessId: identity.businessId } })).result,
    ).toEqual({ evidenceIncomplete: true });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('receipt value');
  } finally {
    warn.mockRestore();
  }
});
