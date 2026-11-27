import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPrismaClient, type PrismaClient } from '../../lib/prisma';
import { ALL_MCP_SCOPES, type JsonObject, type McpPrincipal } from '../mcp/contracts';
import { createMcpExecutor } from '../mcp/executor';
import { createMcpRegistry } from '../mcp/registry';
import { mcpOperations, mcpTools } from '../messages/mcp-tools';
import { createCommunicationsMcp, guardDirectMessageContribution, type CommunicationsOptions } from './index';
import { requireStaticMarketingTemplate } from './campaign-meta';
import { runCampaignDelivery } from './campaign';
import { runMessageDelivery } from './delivery';
import { inQuietHours } from './workflows';

const PHONE = '+919900000001';
const HOUR_MS = 3_600_000;
let prisma: PrismaClient;
let executor: ReturnType<typeof createMcpExecutor>;
let owner: McpPrincipal;
let other: McpPrincipal;
let customerId: string;
let conversationId: string;
let linkedSince = '2026-11-20T10:00:00.000Z';
const sent: { businessId: string; to: string; body: string }[] = [];
let failWithoutReceipt = false;
const priorWorkerSetting = process.env.D10_LITE_MCP_MESSAGE_WORKER;
const options: CommunicationsOptions = {
  whatsApp: {
    web: {
      status: async (businessId) => ({
        status: businessId === owner.businessId ? 'connected' : 'idle',
        qrDataUrl: null,
        connectedAt: linkedSince,
        error: null,
      }),
      isConnected: (businessId) => businessId === owner.businessId,
      sendText: async (businessId, to, body) => {
        sent.push({ businessId, to, body });
        if (failWithoutReceipt) throw new Error('offline fixture timeout');
        return `waweb:${businessId}:fixture-${sent.length}`;
      },
    },
    meta: { status: async () => null, credentialsFor: async () => null },
  },
  messageSendTool: mcpTools.find((tool) => tool.name === 'prepare_message_send')!,
  messageSendOperation: mcpOperations.find((operation) => operation.action === 'MESSAGE_SEND')!,
  getBusinessReviewLink: async (_db, businessId) =>
    businessId === owner.businessId ? { url: 'https://g.page/r/stored-review/review' } : null,
};

async function org(name: string): Promise<McpPrincipal> {
  const user = await prisma.user.create({
    data: { email: `${name}@example.test`, passwordHash: 'test', isVerified: true },
  });
  const business = await prisma.business.create({
    data: { name, userId: user.id, address: '10 Main Street' },
  });
  return {
    subjectUserId: user.id,
    businessOwnerUserId: user.id,
    businessId: business.id,
    clientId: 'webmcp',
    grantId: 'session',
    scopes: ALL_MCP_SCOPES,
    timezone: 'Asia/Kolkata',
  };
}

async function call(name: string, args: JsonObject, principal = owner) {
  const outcome = await executor.callTool(principal, name, args);
  if (!outcome.ok) throw new Error(`${name}: ${outcome.error.code}: ${outcome.error.message}`);
  return outcome.result;
}

function commitArgs(preview: JsonObject) {
  return { operation_id: preview.operation_id, operation_token: preview.operation_token };
}

beforeAll(async () => {
  process.env.D10_LITE_MCP_MESSAGE_WORKER = 'true';
  const sqliteUri = `file:d10-communications-${randomUUID()}?mode=memory&cache=shared`;
  prisma = createPrismaClient(`file:${encodeURIComponent(sqliteUri)}`);
  for (const migration of [
    '20261120094952_init',
    '20261120160300_add_whatsapp_providers',
    '20261120190000_mcp_sales',
    '20261120190100_mcp_communications',
  ]) {
    const source = await readFile(
      new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url),
      'utf8',
    );
    for (const statement of source.split(';'))
      if (statement.trim()) await prisma.$executeRawUnsafe(statement);
  }
  owner = await org('owner');
  other = await org('other');
  executor = createMcpExecutor(
    prisma,
    'fixture-secret',
    createMcpRegistry([
      guardDirectMessageContribution({ mcpTools, mcpOperations }, options),
      createCommunicationsMcp(options),
    ]),
  );
  const customer = await prisma.customer.create({
    data: {
      businessId: owner.businessId,
      customerNumber: 1,
      name: 'Asha',
      nameKey: 'asha',
      phone: PHONE,
      createdBy: owner.subjectUserId,
    },
  });
  customerId = customer.id;
  const firstMessageAt = new Date(Date.now() - HOUR_MS);
  const conversation = await prisma.conversation.create({
    data: {
      businessId: owner.businessId,
      contactName: 'Asha',
      contactPhone: PHONE,
      customerId,
      lastMessageAt: firstMessageAt,
      messages: {
        create: {
          direction: 'INBOUND',
          author: 'CONTACT',
          status: 'RECEIVED',
          body: 'Availability please',
          createdAt: firstMessageAt,
        },
      },
    },
  });
  conversationId = conversation.id;
});

afterAll(async () => {
  if (priorWorkerSetting === undefined) delete process.env.D10_LITE_MCP_MESSAGE_WORKER;
  else process.env.D10_LITE_MCP_MESSAGE_WORKER = priorWorkerSetting;
  await prisma?.$disconnect();
});

test('triage is tenant-scoped, protected by a preview, and reopens on a newer inbound message', async () => {
  const input = {
    conversation_id: conversationId,
    status: 'RESOLVED',
    assigned_user_id: null,
    follow_up_at: null,
    idempotency_key: 'triage-close',
  };
  expect(await executor.callTool(other, 'prepare_conversation_update', input)).toMatchObject({
    ok: false,
    error: { code: 'NOT_FOUND' },
  });
  expect(await call('search_conversations', { query: 'Availability' }, other)).toMatchObject({
    conversations: [],
  });
  const preview = await call('prepare_conversation_update', input);
  expect(await prisma.conversationWork.count()).toBe(0);
  expect(await call('commit_operation', commitArgs(preview))).toMatchObject({
    result: { status: 'RESOLVED' },
  });
  expect(await call('list_inbox', { channel: 'WHATSAPP', status: 'CLOSED' })).toMatchObject({
    conversations: [
      {
        id: conversationId,
        status: 'CLOSED',
        work_status: 'RESOLVED',
        assigned_user_id: null,
        follow_up_at: null,
      },
    ],
    next_cursor: null,
  });
  const followUp = new Date(Date.now() + HOUR_MS).toISOString();
  const waiting = await call('prepare_conversation_update', {
    ...input,
    status: 'WAITING',
    assigned_user_id: owner.subjectUserId,
    follow_up_at: followUp,
    idempotency_key: 'triage-waiting',
  });
  await call('commit_operation', commitArgs(waiting));
  expect(await call('list_inbox', { channel: 'WHATSAPP', status: 'OPEN' })).toMatchObject({
    conversations: [
      {
        id: conversationId,
        status: 'OPEN',
        work_status: 'WAITING',
        assigned_user_id: owner.subjectUserId,
        follow_up_at: followUp,
      },
    ],
  });
  const at = new Date();
  await prisma.message.create({
    data: {
      conversationId,
      body: 'Availability tomorrow?',
      direction: 'INBOUND',
      author: 'CONTACT',
      status: 'RECEIVED',
      createdAt: at,
    },
  });
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { status: 'OPEN', lastMessageAt: at },
  });
  expect(await call('search_conversations', { query: 'Availability' })).toMatchObject({
    conversations: [{ conversation_id: conversationId, status: 'OPEN' }],
  });
  expect(await call('list_inbox', {}, other)).toMatchObject({ conversations: [] });
  expect(await call('list_inbox', { channel: 'WHATSAPP', status: 'OPEN' })).toMatchObject({
    conversations: [
      {
        id: conversationId,
        status: 'OPEN',
        work_status: 'OPEN',
        assigned_user_id: owner.subjectUserId,
        follow_up_at: null,
      },
    ],
  });
});

test('commit queues direct sending, dispatch binds the approved device, and uncertain receipts cannot be silently retried', async () => {
  const input = {
    conversation_id: conversationId,
    body: 'Saturday is available.',
    idempotency_key: 'direct-1',
  };
  expect(
    await executor.callTool(owner, 'prepare_message_send', {
      channel: 'SMS',
      to_phone: PHONE,
      body: 'Example',
      idempotency_key: 'direct-sms',
    }),
  ).toMatchObject({ ok: false, error: { code: 'CHANNEL_UNAVAILABLE' } });
  const preview = await call('prepare_message_send', input);
  expect(preview).toMatchObject({ preview: { delivery: 'whatsapp_web', body: input.body } });
  expect(await prisma.communicationDelivery.count()).toBe(0);
  await call('commit_operation', commitArgs(preview));
  expect(sent).toHaveLength(0);
  linkedSince = '2026-11-20T10:10:00.000Z';
  await runMessageDelivery(prisma, options);
  expect(await call('get_message_delivery', { operation_id: preview.operation_id })).toMatchObject({
    status: 'rejected',
    detail: 'approved_sending_account_changed',
  });
  expect(sent).toHaveLength(0);

  const uncertain = await call('prepare_message_send', { ...input, idempotency_key: 'direct-2' });
  await call('commit_operation', commitArgs(uncertain));
  failWithoutReceipt = true;
  await runMessageDelivery(prisma, options);
  failWithoutReceipt = false;
  expect(await call('get_message_delivery', { operation_id: uncertain.operation_id })).toMatchObject({
    status: 'uncertain',
    retry_requires_reconciliation: true,
  });
  await runMessageDelivery(prisma, options);
  expect(sent).toHaveLength(1);
  await prisma.communicationDelivery.update({
    where: { operationId: String(uncertain.operation_id) },
    data: { createdAt: new Date(Date.now() - 48 * HOUR_MS) },
  });
  const retry = await call('prepare_message_send', { ...input, idempotency_key: 'direct-3' });
  expect(await executor.callTool(owner, 'commit_operation', commitArgs(retry))).toMatchObject({
    ok: false,
    error: {
      code: 'CONFLICT',
      details: { delivery: { operation_id: uncertain.operation_id, status: 'uncertain' } },
    },
  });
  expect(
    await executor.callTool(other, 'get_message_delivery', { operation_id: uncertain.operation_id }),
  ).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
});

test('implicit booking destination detects mismatched customer and checks booking again before sending', async () => {
  const alternate = await prisma.customer.create({
    data: {
      businessId: owner.businessId,
      customerNumber: 2,
      name: 'Maya',
      nameKey: 'maya',
      phone: PHONE,
      createdBy: owner.subjectUserId,
    },
  });
  const startsAt = new Date(Date.now() + 24 * HOUR_MS);
  const booking = await prisma.booking.create({
    data: {
      businessId: owner.businessId,
      customerId: alternate.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      businessTimezone: owner.timezone,
      createdBy: owner.subjectUserId,
      status: 'CONFIRMED',
    },
  });
  const input = { booking_id: booking.id, message_type: 'CONFIRMATION', idempotency_key: 'booking-send' };
  expect(await executor.callTool(owner, 'prepare_booking_message', input)).toMatchObject({
    ok: false,
    error: { code: 'INVALID_ARGUMENT' },
  });
  await prisma.conversation.update({ where: { id: conversationId }, data: { customerId: alternate.id } });
  const preview = await call('prepare_booking_message', input);
  const committed = await call('commit_operation', commitArgs(preview));
  expect(committed).toMatchObject({ result: { status: 'queued', booking_id: booking.id } });
  await prisma.booking.update({
    where: { id: booking.id },
    data: { status: 'CANCELLED', updatedAt: new Date(Date.now() + 2_000) },
  });
  const priorCount = sent.length;
  await runMessageDelivery(prisma, options);
  expect(sent).toHaveLength(priorCount);
  expect(await call('get_message_delivery', { operation_id: preview.operation_id })).toMatchObject({
    status: 'rejected',
  });
  await prisma.conversation.update({ where: { id: conversationId }, data: { customerId } });
});

test('verified provider misses can reopen a cancelled callback without duplicating its task', async () => {
  const callRow = await prisma.call.create({
    data: {
      businessId: owner.businessId,
      direction: 'INBOUND',
      fromNumber: PHONE,
      provider: 'fixture-provider',
      providerCallId: 'real-call-fixture',
      status: 'COMPLETED',
      completedAt: new Date(),
      disconnectReason: 'NO_ANSWER',
      roomName: 'fixture-room',
      sipParticipantIdentity: 'fixture-caller',
      events: {
        create: { providerEventId: 'provider:terminal-fixture', type: 'call.ended', occurredAt: new Date() },
      },
    },
  });
  const prior = await prisma.salesTask.create({
    data: {
      businessId: owner.businessId,
      callId: callRow.id,
      title: 'Return call',
      status: 'CANCELLED',
      createdBy: owner.subjectUserId,
      updatedBy: owner.subjectUserId,
    },
  });
  expect(await call('list_missed_calls', { only_unassigned: true })).toMatchObject({
    coverage: 'live_inbound_unavailable',
    calls: [{ callback_task_id: prior.id, callback_status: 'CANCELLED' }],
  });
  const prepared = await call('prepare_callback_task', {
    call_id: callRow.id,
    assigned_user_id: owner.subjectUserId,
    due_at: new Date(Date.now() + HOUR_MS).toISOString(),
    idempotency_key: 'reopen-callback',
  });
  expect(prepared).toMatchObject({
    preview: { effect: 'reopen_cancelled_callback', callback_task_id: prior.id },
  });
  expect(await call('commit_operation', commitArgs(prepared))).toMatchObject({
    result: { callback_task_id: prior.id, callback_status: 'OPEN' },
  });
  expect(await prisma.salesTask.count({ where: { callId: callRow.id } })).toBe(1);
});

test('only opted-in completed visits can queue a neutral review request and acceptance deduplicates the visit', async () => {
  const booking = await prisma.booking.create({
    data: {
      businessId: owner.businessId,
      customerId,
      startsAt: new Date(Date.now() - 3 * HOUR_MS),
      endsAt: new Date(Date.now() - 2 * HOUR_MS),
      businessTimezone: owner.timezone,
      createdBy: owner.subjectUserId,
      status: 'COMPLETED',
    },
  });
  const input = { booking_id: booking.id, idempotency_key: 'review-first' };
  expect(await executor.callTool(owner, 'prepare_review_request', input)).toMatchObject({
    ok: false,
    error: { code: 'FORBIDDEN' },
  });
  const preference = await call('prepare_contact_preference', {
    customer_id: customerId,
    purpose: 'REVIEW',
    opted_in: true,
    source: 'IN_PERSON',
    idempotency_key: 'review-consent',
  });
  await call('commit_operation', commitArgs(preference));
  const prepared = await call('prepare_review_request', input);
  expect(prepared).toMatchObject({
    preview: {
      review_link: 'https://g.page/r/stored-review/review',
      body: expect.stringContaining('share your honest experience'),
    },
  });
  const count = sent.length;
  expect(await call('commit_operation', commitArgs(prepared))).toMatchObject({
    result: { review_request_status: 'queued' },
  });
  expect(sent).toHaveLength(count);
  await runMessageDelivery(prisma, options);
  expect(sent).toHaveLength(count + 1);
  expect(await call('get_message_delivery', { operation_id: prepared.operation_id })).toMatchObject({
    status: 'accepted',
    message_status: 'sent',
  });
  expect(
    await call('prepare_review_request', { ...input, idempotency_key: 'review-duplicate' }),
  ).toMatchObject({ status: 'already_requested' });
});

test('campaign preview accepts only exact approved static templates and quiet hours handle midnight', () => {
  const template = {
    id: '123456',
    name: 'fall_offer',
    language: 'en_US',
    status: 'APPROVED',
    category: 'MARKETING',
    components: [{ type: 'BODY', text: 'Autumn appointments are available.' }],
  };
  expect(requireStaticMarketingTemplate({ data: [template] }, 'fall_offer', 'en_US')).toEqual({
    id: '123456',
    body: 'Autumn appointments are available.',
  });
  expect(() =>
    requireStaticMarketingTemplate(
      { data: [{ ...template, components: [{ type: 'BODY', text: 'Hello {{1}}.' }] }] },
      'fall_offer',
      'en_US',
    ),
  ).toThrow();
  expect(() =>
    requireStaticMarketingTemplate({ data: [{ ...template, status: 'PENDING' }] }, 'fall_offer', 'en_US'),
  ).toThrow();
  expect(inQuietHours(15, 1320, 360)).toBe(true);
  expect(inQuietHours(360, 1320, 360)).toBe(false);
});

test('queued campaigns honor revocation and pause before attempting provider delivery', async () => {
  const current = process.env.D10_LITE_MCP_CAMPAIGN_WORKER;
  process.env.D10_LITE_MCP_CAMPAIGN_WORKER = 'true';
  const baseExecutor = executor;
  try {
    const account = await prisma.whatsAppAccount.create({
      data: {
        businessId: owner.businessId,
        wabaId: '101',
        phoneNumberId: '202',
        tokenCiphertext: 'fixture',
        status: 'CONNECTED',
        connectedAt: new Date(),
        displayPhoneNumber: '+911111111111',
      },
    });
    let providerPosts = 0;
    const campaignOptions: CommunicationsOptions = {
      ...options,
      graphApiVersion: 'v25.0',
      whatsApp: {
        ...options.whatsApp,
        meta: {
          status: async () => account,
          credentialsFor: async () => ({
            wabaId: account.wabaId,
            phoneNumberId: account.phoneNumberId,
            accessToken: 'offline-fixture',
          }),
        },
      },
      fetchMeta: async (_url, init) => {
        if (init?.method === 'POST') {
          providerPosts += 1;
          return Response.json({ messages: [{ id: `wamid.campaign-fixture-${providerPosts}` }] });
        }
        return Response.json({
          data: [
            {
              id: '303',
              name: 'fall_offer',
              language: 'en_US',
              status: 'APPROVED',
              category: 'MARKETING',
              components: [{ type: 'BODY', text: 'Autumn appointments are available.' }],
            },
          ],
        });
      },
    };
    executor = createMcpExecutor(
      prisma,
      'fixture-secret',
      createMcpRegistry([createCommunicationsMcp(campaignOptions)]),
    );
    async function setConsent(optedIn: boolean, key: string) {
      const prepared = await call('prepare_contact_preference', {
        customer_id: customerId,
        purpose: 'MARKETING',
        opted_in: optedIn,
        source: 'CUSTOMER_REQUEST',
        idempotency_key: key,
      });
      await call('commit_operation', commitArgs(prepared));
    }
    const send = {
      template_name: 'fall_offer',
      language: 'en_US',
      criteria: 'Repeat visitors',
      customer_ids: [customerId],
    };
    await setConsent(true, 'campaign-opt-in');
    const prepared = await call('prepare_campaign_send', { ...send, idempotency_key: 'campaign-revoked' });
    expect(prepared).toMatchObject({
      preview: {
        body: 'Autumn appointments are available.',
        recipients: [{ customer_id: customerId, destination: PHONE }],
      },
    });
    expect(await call('commit_operation', commitArgs(prepared))).toMatchObject({
      result: { queued_recipients: 1 },
    });
    await setConsent(false, 'campaign-opt-out');
    await runCampaignDelivery(prisma, campaignOptions);
    expect(providerPosts).toBe(0);
    expect(await prisma.communicationCampaignRecipient.findFirst()).toMatchObject({
      status: 'EXCLUDED',
      detail: 'consent_recipient_or_owner_changed',
    });

    await setConsent(true, 'campaign-second-opt-in');
    const next = await call('prepare_campaign_send', { ...send, idempotency_key: 'campaign-paused' });
    const queued = await call('commit_operation', commitArgs(next));
    const result = queued.result as { campaign: { campaign_id: string } };
    const pause = await call('prepare_campaign_send', {
      action: 'PAUSE',
      campaign_id: result.campaign.campaign_id,
      idempotency_key: 'campaign-pause',
    });
    await call('commit_operation', commitArgs(pause));
    await runCampaignDelivery(prisma, campaignOptions);
    expect(providerPosts).toBe(0);
    expect(
      await prisma.communicationCampaign.findUnique({ where: { id: result.campaign.campaign_id } }),
    ).toMatchObject({ stage: 'PAUSED' });

    const final = await call('prepare_campaign_send', { ...send, idempotency_key: 'campaign-accepted' });
    await call('commit_operation', commitArgs(final));
    await runCampaignDelivery(prisma, campaignOptions);
    expect(providerPosts).toBe(1);
    expect(
      await prisma.communicationCampaignRecipient.findFirst({
        where: { providerMessageId: 'wamid.campaign-fixture-1' },
      }),
    ).toMatchObject({ status: 'ACCEPTED' });
  } finally {
    executor = baseExecutor;
    if (current === undefined) delete process.env.D10_LITE_MCP_CAMPAIGN_WORKER;
    else process.env.D10_LITE_MCP_CAMPAIGN_WORKER = current;
  }
});
