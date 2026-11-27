import { afterAll, beforeAll, expect, test } from 'bun:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import type { Server } from 'node:http';
import type { PrismaClient } from '../../generated/prisma/client';
import { ALL_MCP_SCOPES, type JsonObject, type McpPrincipal } from '../mcp/contracts';
import { createMcpRegistry } from '../mcp/registry';
import { createAiCreditMcp, createAiCreditReadApi, type AiCreditReadService } from './mcp-tools';
import { createAiCreditPricePolicy } from './pricing';
import { createAiCreditRouter } from './router';
import { AiCreditError } from './service';

const businessId = 'business-a';
const date = new Date('2026-11-21T00:00:00Z');
const secret = 'fixture-ai-credit-auth';
const memberScopes = ['biz:billing:read', 'biz:ai:use', 'biz:communications:write'] as const;
const membership = (role: 'MANAGER' | 'STAFF', scopes = [...memberScopes]) => ({
  role,
  status: 'ACTIVE',
  scopes,
});
const members = {
  manager: membership('MANAGER'),
  staff: membership('STAFF'),
  operator: membership('STAFF', ['biz:ai:use']),
};
const db = {
  user: {
    findUnique: async ({ where }: { where: { id: string } }) =>
      ['owner', 'manager', 'staff', 'operator', 'visitor'].includes(where.id)
        ? { id: where.id, businessId }
        : null,
  },
  business: {
    findUnique: async ({
      where,
      select,
    }: {
      where: { id: string };
      select: { memberships?: { where: { userId: keyof typeof members } } };
    }) =>
      where.id === businessId
        ? {
            userId: 'owner',
            id: businessId,
            name: 'Fixture',
            user: { timezone: 'Asia/Kolkata' },
            memberships:
              select.memberships && members[select.memberships.where.userId]
                ? [members[select.memberships.where.userId]]
                : [],
          }
        : null,
    findMany: async () => [{ id: businessId, name: 'Fixture', userId: 'owner' }],
  },
  businessMembership: {
    findUnique: async ({
      where,
    }: {
      where: { businessId_userId: { businessId: string; userId: keyof typeof members } };
    }) => members[where.businessId_userId.userId] ?? null,
  },
  businessFeature: { findMany: async () => [{ featureId: 'calling' }, { featureId: 'social_content' }] },
  aiCreditJob: {
    findMany: async ({ where }: { where: { businessId: string; id: { in: string[] } } }) => {
      expect(where.businessId).toBe(businessId);
      return where.id.in.map((id) => ({ id, feature: 'assistant_text' }));
    },
  },
} as unknown as PrismaClient;

const pricing = createAiCreditPricePolicy({
  D10_LITE_AI_CREDIT_MODE: 'pilot',
  D10_LITE_AI_CREDIT_PILOT_BUSINESS_IDS: businessId,
  D10_LITE_AI_CREDIT_RATE_CARD: JSON.stringify({
    version: 'fixture-approved',
    rates: { assistant_text: 2, image_1k: 4, image_2k: 7, ivr_audio: 1 },
  }),
});

let walletReads = 0;
const credits = {
  async getBalance(id: string) {
    expect(id).toBe(businessId);
    walletReads++;
    return {
      businessId,
      availableCredits: 12,
      heldCredits: 3,
      grantedCredits: 25,
      spentCredits: 10,
      provider_cost: 123,
      currency: 'USD',
    };
  },
  async listActivity(id: string, args: { limit: number; cursor?: string }) {
    expect(id).toBe(businessId);
    expect(args.limit).toBe(1);
    if (args.cursor) expect(args.cursor).toBe('fixture-next-cursor');
    return {
      movements: [
        {
          id: 'movement-id',
          businessId,
          jobId: 'staff-job',
          kind: 'hold',
          credits: 3,
          availableDelta: -3,
          heldDelta: 3,
          actorId: 'staff',
          requestKey: 'private-idempotency-key',
          reason: 'private-provider-reason',
          createdAt: date,
        },
      ],
      nextCursor: args.cursor ? null : 'fixture-next-cursor',
    };
  },
  async getJob(id: string, jobId: string) {
    expect(id).toBe(businessId);
    if (!['owner-job', 'staff-job', 'operator-job'].includes(jobId))
      throw new AiCreditError('NOT_FOUND', 'private-storage-diagnostic');
    return {
      id: jobId,
      businessId,
      actorId: jobId.split('-')[0]!,
      feature: 'assistant_text',
      channel: 'mcp',
      status: jobId === 'staff-job' ? 'pending' : 'succeeded',
      maxCredits: 3,
      chargedCredits: 2,
      deliveredUnits: 1,
      result: { prompt: 'private-tool-content', provider_cost: 987 },
      priceVersion: 'fixture-approved',
      priceSnapshot: { requestedUnits: 1, providerInvoiceId: 'private-receipt' },
      createdAt: date,
      updatedAt: date,
      settledAt: jobId === 'staff-job' ? null : date,
    };
  },
} as unknown as AiCreditReadService;

function principal(
  userId: 'owner' | 'manager' | 'staff' | 'operator' | 'visitor',
  scopes?: readonly string[],
): McpPrincipal {
  return {
    subjectUserId: userId,
    businessOwnerUserId: 'owner',
    businessId,
    clientId: 'webmcp',
    grantId: 'session',
    scopes:
      scopes ?? (userId === 'owner' ? ALL_MCP_SCOPES : userId === 'operator' ? ['biz:ai:use'] : memberScopes),
    timezone: 'Asia/Kolkata',
    features: ['calling', 'social_content'],
  };
}

const api = createAiCreditReadApi(credits, pricing);
const registry = createMcpRegistry([createAiCreditMcp(credits, pricing)]);
const forbidden = { code: 'FORBIDDEN' };

async function invoke(name: string, actor: McpPrincipal, args: JsonObject) {
  return registry.getTool(name)!.handler(
    {
      prisma: db,
      principal: actor,
      prepareOperation: async () => {
        throw new Error('Credit reads cannot prepare a write.');
      },
    },
    args,
  );
}

test('owners and billing managers get a no-leak statement, while staff lack statement access', async () => {
  const balance = await invoke('get_ai_credit_balance', principal('owner'), {});
  expect(balance).toMatchObject({
    business_id: businessId,
    funding: 'pilot_grants',
    credit_unit: 'credit',
    available_credits: 12,
    held_credits: 3,
    total_granted_credits: 25,
    total_spent_credits: 10,
    purchased_credits: null,
    reset_at: null,
  });
  expect(balance).not.toHaveProperty('provider_cost');
  expect(await invoke('list_ai_credit_activity', principal('manager'), { limit: 1 })).toMatchObject({
    movements: [
      {
        movement_id: 'movement-id',
        feature: 'assistant_text',
        available_delta_credits: -3,
        held_delta_credits: 3,
      },
    ],
    next_cursor: 'fixture-next-cursor',
  });
  const page = await api.activity(db, principal('manager'), { limit: 1, cursor: 'fixture-next-cursor' });
  expect(page.next_cursor).toBeNull();
  expect(JSON.stringify(page)).not.toContain('private-');
  await expect(invoke('get_ai_credit_balance', principal('staff'), {})).rejects.toMatchObject(forbidden);
  await expect(
    invoke('get_ai_credit_balance', principal('manager', ['biz:ai:use']), {}),
  ).rejects.toMatchObject(forbidden);
  await expect(invoke('get_ai_credit_balance', principal('visitor'), {})).rejects.toMatchObject(forbidden);
});

test('staff can retrieve their own pending receipt without seeing outputs or foreign receipts', async () => {
  const pending = await invoke('get_ai_credit_receipt', principal('staff'), { job_id: 'staff-job' });
  expect(pending).toMatchObject({
    receipt: {
      status: 'pending',
      delivered_units: null,
      charged_credits: null,
      maximum_credits: 3,
      held_credits: 3,
    },
  });
  expect(JSON.stringify(pending)).not.toContain('private-');
  await expect(
    invoke('get_ai_credit_receipt', principal('staff'), { job_id: 'owner-job' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(
    await invoke('get_my_ai_credit_receipt', principal('operator'), { job_id: 'operator-job' }),
  ).toMatchObject({
    receipt: { job_id: 'operator-job', charged_credits: 2 },
  });
  await expect(
    invoke('get_my_ai_credit_receipt', principal('operator'), { job_id: 'owner-job' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    invoke('get_ai_credit_receipt', principal('operator'), { job_id: 'operator-job' }),
  ).rejects.toMatchObject(forbidden);
  const settled = await invoke('get_ai_credit_receipt', principal('manager'), { job_id: 'owner-job' });
  expect(settled).toMatchObject({
    receipt: {
      status: 'succeeded',
      delivered_units: 1,
      charged_credits: 2,
      held_credits: 0,
      price_version: 'fixture-approved',
    },
  });
  await expect(
    invoke('get_ai_credit_receipt', principal('owner'), { job_id: 'foreign-job' }),
  ).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'Credit receipt not found.',
  });
});

test('estimates expose bounded pilot rates and describe permission and balance without supplier costs', async () => {
  const image = await invoke('estimate_ai_credit_job', principal('owner'), {
    feature: 'image_1k',
    requested_units: 4,
  });
  expect(image).toMatchObject({
    feature: 'image_1k',
    mode: 'pilot',
    estimated_credits: 16,
    maximum_credits: 16,
    access_status: 'insufficient_credits',
    may_start_with_credits: false,
    creates_hold: false,
  });
  expect(image).not.toHaveProperty('available_credits');
  const before = walletReads;
  const staff = await invoke('estimate_ai_credit_job', principal('staff'), { feature: 'image_1k' });
  expect(staff).toMatchObject({ estimated_credits: 4, access_status: 'permission_required' });
  expect(walletReads).toBe(before);
  const audio = await invoke('estimate_ai_credit_job', principal('staff'), {
    feature: 'ivr_audio',
    requested_units: 13,
  });
  expect(audio).toMatchObject({ unit: 'new_clip', requested_units: 13, estimated_credits: 13 });
  await expect(
    invoke('estimate_ai_credit_job', principal('owner'), { feature: 'image_1k', requested_units: 5 }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await expect(
    invoke('estimate_ai_credit_job', principal('staff'), { feature: 'ivr_audio', requested_units: 14 }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(
    await invoke('estimate_ai_credit_job', principal('owner'), { feature: 'live_call', requested_units: 60 }),
  ).toMatchObject({
    status: 'unavailable',
    maximum_credits: null,
    estimated_credits: null,
    unavailable_reason: 'FEATURE_UNAVAILABLE',
  });
});

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  const app = express();
  app.use('/api/ai-credits', createAiCreditRouter(db, secret, credits, pricing));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('REST fixture failed to listen');
  baseUrl = `http://127.0.0.1:${address.port}/api/ai-credits`;
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
});

test('authenticated GET routes share MCP scopes, exact query validation and safe response objects', async () => {
  const get = (path: string, userId?: string) =>
    fetch(baseUrl + path, {
      headers: userId ? { authorization: `Bearer ${jwt.sign({ userId }, secret)}` } : {},
    });
  expect((await get('/balance')).status).toBe(401);
  expect((await get('/balance?business_id=foreign', 'owner')).status).toBe(400);
  expect((await get('/balance', 'staff')).status).toBe(403);
  expect((await get('/receipts/owner-job', 'staff')).status).toBe(404);
  expect((await get('/receipts/owner-job', 'operator')).status).toBe(404);
  const receipt = await get('/receipts/operator-job', 'operator');
  expect(await receipt.json()).toMatchObject({ receipt: { job_id: 'operator-job', charged_credits: 2 } });
  const result = await get('/activity?limit=1', 'manager');
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).toMatchObject({ next_cursor: 'fixture-next-cursor' });
  const quote = await get('/estimate?feature=ivr_audio&requested_units=13', 'staff');
  expect(await quote.json()).toMatchObject({
    estimated_credits: 13,
    requested_units: 13,
    creates_hold: false,
  });
  expect((await get('/estimate?feature=ivr_audio&requested_units=14', 'staff')).status).toBe(400);
});
