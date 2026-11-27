import { afterAll, beforeAll, expect, test } from 'bun:test';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { FEATURES } from '../../../shared/features';
import { createPrismaClient, type PrismaClient } from '../../lib/prisma';
import { bookingDays, resolveBusinessTimezone } from '../business';
import { addLocalDays, isoWeekdayOf, localDateOf } from '../business/time';
import * as businessMcp from '../business/mcp-tools';
import * as aiMcp from '../ai/mcp-tools';
import * as businessProfilerMcp from '../business-profiler/mcp-tools';
import * as callingMcp from '../calling/mcp-tools';
import * as knowledgeBaseMcp from '../knowledge-base/mcp-tools';
import * as membersMcp from '../members/mcp-tools';
import * as messagesMcp from '../messages/mcp-tools';
import * as paymentsMcp from '../payments/mcp-tools';
import * as websiteMcp from '../website/mcp-tools';
import { createWhatsAppProviders } from '../messages';
import { createCommunicationsMcp, guardDirectMessageContribution } from '../mcp-communications';
import { createWebsiteInquiryRouter, getBusinessReviewLink, presenceMcp } from '../mcp-presence';
import { salesMcp } from '../mcp-sales';
import { hashMcpToken } from '../mcp/auth';
import { ALL_MCP_SCOPES, type JsonObject } from '../mcp/contracts';
import { mountMcp } from '../mcp/mount';
import { ownerMcp } from './index';

const jwtSecret = 'disposable-toolkit-fixture-secret';
const remoteToken = `d10_mcp_${randomBytes(32).toString('base64url')}`;
const timezone = 'Asia/Kolkata';
let prisma: PrismaClient;
let server: Server;
let base: string;
let userToken: string;
let businessId: string;
let specialDate: string;

beforeAll(async () => {
  const sqliteUri = `file:d10-owner-${randomUUID()}?mode=memory&cache=shared`;
  prisma = createPrismaClient(`file:${encodeURIComponent(sqliteUri)}`);
  const directory = new URL('../../prisma/migrations/', import.meta.url);
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue;
    for (const statement of (await readFile(new URL(`${entry.name}/migration.sql`, directory), 'utf8')).split(
      ';',
    )) {
      if (statement.trim()) await prisma.$executeRawUnsafe(statement);
    }
  }
  const account = await prisma.user.create({
    data: { email: 'toolkit@example.test', passwordHash: 'test', isVerified: true },
  });
  const business = await prisma.business.create({
    data: { userId: account.id, name: 'Test studio', publicSlug: 'test-studio' },
  });
  businessId = business.id;
  await prisma.user.update({ where: { id: account.id }, data: { businessId } });
  // Full catalog coverage needs active feature entitlements on this fixture.
  await prisma.businessFeature.createMany({
    data: FEATURES.map(({ id: featureId }) => ({
      businessId,
      featureId,
      paidThrough: new Date(Date.now() + 3600_000),
    })),
  });
  await prisma.businessWebsite.create({ data: { businessId, published: true } });
  specialDate = addLocalDays(localDateOf(new Date(), timezone), 3);
  await prisma.businessSettings.create({
    data: {
      businessId,
      timezone,
      hoursConfiguredAt: new Date(),
      weeklyHours: { create: [{ isoWeekday: isoWeekdayOf(specialDate), startMinute: 540, endMinute: 720 }] },
    },
  });
  userToken = jwt.sign({ userId: account.id }, jwtSecret, { expiresIn: '1h' });

  const app = express();
  app.use(express.json());
  app.use('/api/website-engagement', createWebsiteInquiryRouter(prisma));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an IP listener.');
  base = `http://127.0.0.1:${address.port}`;
  const whatsApp = createWhatsAppProviders(prisma);
  const communications = {
    whatsApp,
    getBusinessReviewLink,
    messageSendTool: messagesMcp.mcpTools.find((tool) => tool.name === 'prepare_message_send')!,
    messageSendOperation: messagesMcp.mcpOperations.find((operation) => operation.action === 'MESSAGE_SEND')!,
  };
  mountMcp(app, prisma, jwtSecret, {
    config: { enabled: true, baseUrl: base, appUrl: base },
    resolveTimezone: resolveBusinessTimezone,
    contributions: [
      businessMcp,
      guardDirectMessageContribution(messagesMcp, communications),
      callingMcp,
      paymentsMcp,
      websiteMcp,
      membersMcp,
      aiMcp,
      businessProfilerMcp,
      knowledgeBaseMcp,
      salesMcp,
      createCommunicationsMcp(communications),
      presenceMcp,
      ownerMcp,
    ],
  });
  const client = await prisma.mcpOAuthClient.create({ data: { id: 'toolkit-fixture-client', metadata: {} } });
  const grant = await prisma.mcpGrant.create({
    data: {
      clientId: client.id,
      businessId,
      subjectUserId: account.id,
      resource: `${base}/mcp`,
      scopes: [...ALL_MCP_SCOPES],
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });
  await prisma.mcpToken.create({
    data: {
      hash: hashMcpToken(remoteToken),
      kind: 'ACCESS',
      grantId: grant.id,
      scopes: [...ALL_MCP_SCOPES],
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });
});

afterAll(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma?.$disconnect();
});

async function localTool(name: string, args: JsonObject) {
  const response = await fetch(`${base}/api/mcp/session/tools/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ arguments: args }),
  });
  const data = (await response.json()) as { result?: JsonObject; error?: { code: string; message: string } };
  if (!response.ok || !data.result)
    throw new Error(`${response.status} ${data.error?.code ?? ''} ${data.error?.message ?? name}`);
  return data.result;
}

function approve(draft: JsonObject) {
  return localTool('commit_operation', {
    operation_id: draft.operation_id,
    operation_token: draft.operation_token,
  });
}

test('all catalog tools are exposed through the authenticated browser and remote MCP', async () => {
  const catalog = await readFile(new URL('../../../docs/BUSINESS_MCP_TOOLKIT.md', import.meta.url), 'utf8');
  const content = catalog.split('## First release')[1]!.split('## How Claude and Codex should behave')[0]!;
  const catalogNames = [
    ...new Set([...content.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!)),
  ];
  const browser = await fetch(`${base}/api/mcp/session/tools`, {
    headers: { authorization: `Bearer ${userToken}` },
  });
  const browserTools = ((await browser.json()) as { tools: { name: string }[] }).tools
    .map((tool) => tool.name)
    .sort();
  expect(catalogNames.filter((name) => !browserTools.includes(name))).toEqual([]);
  const headers = {
    authorization: `Bearer ${remoteToken}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const rpc = async (method: string, params: JsonObject = {}) => {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!response.ok) throw new Error(`MCP ${response.status} ${await response.text()}`);
    const raw = await response.text();
    const frame = response.headers.get('content-type')?.includes('text/event-stream')
      ? raw
          .split(/\r?\n/)
          .find((line) => line.startsWith('data: '))
          ?.slice(6)
      : raw;
    if (!frame) throw new Error(`MCP returned no result frame for ${method} (${response.status})`);
    return JSON.parse(frame) as {
      result?: { tools?: { name: string }[]; structuredContent?: JsonObject };
      error?: JsonObject;
    };
  };
  const remote = await rpc('tools/list');
  expect(remote.error).toBeUndefined();
  expect(remote.result?.tools?.map((tool) => tool.name).sort()).toEqual(browserTools);
  expect(await rpc('tools/call', { name: 'get_owner_briefing', arguments: {} })).toMatchObject({
    result: { structuredContent: { timezone } },
  });
  const preview = await rpc('tools/call', {
    name: 'prepare_customer_creation',
    arguments: { name: 'Remote smoke customer', idempotency_key: 'smoke-customer-create' },
  });
  const prepared = preview.result?.structuredContent;
  expect(prepared).toMatchObject({ status: 'pending' });
  const approval = { operation_id: prepared?.operation_id, operation_token: prepared?.operation_token };
  expect(await rpc('tools/call', { name: 'commit_operation', arguments: approval })).toMatchObject({
    result: { structuredContent: { status: 'executed' } },
  });
  expect(await rpc('tools/call', { name: 'commit_operation', arguments: approval })).toMatchObject({
    result: { structuredContent: { replayed: true } },
  });
});

test('special hours need approval, change normal slot availability and can be restored', async () => {
  const available = async () =>
    (await bookingDays(prisma, { businessId, from: specialDate, to: specialDate })).days[0]?.available.length;
  expect(await available()).toBeGreaterThan(0);
  const draft = await localTool('prepare_business_special_hours', {
    local_date: specialDate,
    windows: [],
    website_notice: 'Closed for the day',
  });
  expect(await available()).toBeGreaterThan(0);
  expect(await approve(draft)).toMatchObject({ status: 'executed' });
  expect(await available()).toBe(0);
  expect(await approve(draft)).toMatchObject({ replayed: true });
  await approve(
    await localTool('prepare_business_special_hours', { local_date: specialDate, windows: null }),
  );
  expect(await available()).toBeGreaterThan(0);
});

test('a website inquiry appears in the follow-up queue and becomes one linked lead', async () => {
  await approve(
    await localTool('prepare_website_call_to_action', { kind: 'INQUIRY', label: 'Ask about a visit' }),
  );
  const received = await fetch(`${base}/api/website-engagement/test-studio/inquiries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Fixture customer',
      contact: 'visitor@example.test',
      message: 'Are you open Friday?',
      campaign: 'pilot',
    }),
  });
  expect(received.status).toBe(202);
  const inquiry = await prisma.websiteInquiry.findFirstOrThrow({ where: { businessId } });
  expect(await localTool('list_follow_up_queue', {})).toMatchObject({
    items: [{ id: inquiry.id, kind: 'website_inquiry' }],
  });
  await approve(
    await localTool('prepare_lead_creation', { title: 'Friday inquiry', website_inquiry_id: inquiry.id }),
  );
  expect(await prisma.salesLead.count({ where: { businessId, websiteInquiryId: inquiry.id } })).toBe(1);
  expect(await localTool('list_follow_up_queue', {})).toMatchObject({ items: [] });
});

test('an uncertain social post cannot queue an identical write under a new approval', async () => {
  const keys = [
    'D10_LITE_MARKETING_WORKER',
    'D10_LITE_MARKETING_GRAPH_VERSION',
    'D10_LITE_MARKETING_CONNECTIONS',
  ] as const;
  const before = keys.map((key) => process.env[key]);
  try {
    process.env.D10_LITE_MARKETING_WORKER = 'true';
    process.env.D10_LITE_MARKETING_GRAPH_VERSION = 'v27.0';
    process.env.D10_LITE_MARKETING_CONNECTIONS = JSON.stringify([
      { businessId, page: { id: '100001', name: 'Test page', token: 'fixture' } },
    ]);
    const input = { message: 'Hours for the weekend' };
    const first = await approve(
      await localTool('prepare_social_post', { ...input, idempotency_key: 'social-fixture-initial' }),
    );
    const actionId = (first.result as JsonObject).action_id as string;
    await prisma.ownerMarketingAction.update({ where: { id: actionId }, data: { status: 'UNCERTAIN' } });
    const repeat = await approve(
      await localTool('prepare_social_post', { ...input, idempotency_key: 'social-fixture-repeat' }),
    );
    expect(repeat).toMatchObject({
      result: { action_id: actionId, status: 'UNCERTAIN', existing_action: true },
    });
    expect(await prisma.ownerMarketingAction.count({ where: { businessId } })).toBe(1);
  } finally {
    keys.forEach((key, index) => {
      if (before[index] === undefined) delete process.env[key];
      else process.env[key] = before[index];
    });
  }
});
