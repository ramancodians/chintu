import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { postgresTestDatabase } from '../../test/postgres';
import { createChintuWhatsAppHandoff } from './chintu-whatsapp-handoff';

let db: Awaited<ReturnType<typeof postgresTestDatabase>>;

beforeAll(async () => {
  db = await postgresTestDatabase();
  await db.prisma.business.create({
    data: {
      id: config.businessId,
      name: 'Chintu fixture',
      user: { create: { email: 'chintu-fixture@example.test', passwordHash: 'test' } },
    },
  });
});

afterAll(async () => {
  await db?.close();
});

const config = {
  businessId: 'business_chintu',
  phoneNumberId: '101',
  flowId: '333',
  templateName: 'chintu_details',
  templateLanguage: 'en_US',
  graphApiVersion: 'v25.0',
};
const account = {
  id: 'connected_account',
  wabaId: '202',
  phoneNumberId: config.phoneNumberId,
  status: 'CONNECTED',
  displayPhoneNumber: null,
  verifiedName: null,
  tokenExpiresAt: null,
  connectedAt: new Date(),
  disconnectedAt: null,
};
const meta = {
  status: async (businessId: string) => (businessId === config.businessId ? account : null),
  credentialsFor: async (businessId: string) =>
    businessId === config.businessId
      ? { wabaId: account.wabaId, phoneNumberId: account.phoneNumberId, accessToken: 'test-token' }
      : null,
};
const input = { callerNumber: '+919812345678', callId: 'call_1', intakeId: 'intake_1' };

function provider({
  route = config,
  flowId = route.flowId,
  flowStatus = 'PUBLISHED',
  receipt = true,
  receiptId = 'wamid.receipt_123',
  templateResponse = 200,
  templateLanguage = route.templateLanguage,
  templateStatus = 'APPROVED',
  flowOwner = account.wabaId,
}: {
  route?: Pick<typeof config, 'flowId' | 'templateName' | 'templateLanguage'>;
  flowId?: string;
  flowStatus?: string;
  receipt?: boolean;
  receiptId?: string;
  templateResponse?: number;
  templateLanguage?: string;
  templateStatus?: string;
  flowOwner?: string;
} = {}) {
  const posts: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const requests: string[] = [];
  const http = async (url: URL, options: RequestInit): Promise<Response> => {
    expect(url.origin).toBe('https://graph.facebook.com');
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer test-token');
    requests.push(url.href);
    if (url.pathname === `/v25.0/${route.flowId}`)
      return Response.json({
        id: route.flowId,
        name: 'Chintu details form',
        status: flowStatus,
        whatsapp_business_account: { id: flowOwner },
      });
    if (url.pathname === '/v25.0/202/message_templates') {
      expect(url.searchParams.get('name')).toBe(route.templateName);
      expect(url.searchParams.get('language')).toBe(route.templateLanguage);
      return Response.json(
        {
          data: [
            {
              name: route.templateName,
              language: templateLanguage,
              status: templateStatus,
              components: [
                { type: 'BODY', text: 'Here is the Chintu form you requested.' },
                { type: 'BUTTONS', buttons: [{ type: 'FLOW', flow_id: flowId }] },
              ],
            },
          ],
        },
        { status: templateResponse },
      );
    }
    expect(options.method).toBe('POST');
    const payload = JSON.parse(String(options.body)) as Record<string, unknown>;
    posts.push({ url: url.href, payload });
    return receipt ? Response.json({ messages: [{ id: receiptId }] }) : Response.json({}, { status: 502 });
  };
  return { http, posts, requests };
}

test('queues one approved Flow template, saves a receipt and scopes its callback token', async () => {
  const graph = provider();
  const a = createChintuWhatsAppHandoff(db.prisma, meta, { ...config, http: graph.http });
  const b = createChintuWhatsAppHandoff(db.connect(), meta, { ...config, localeRoutes, http: graph.http });
  expect(
    await Promise.all([
      a.queueDetailsForm(input),
      b.queueDetailsForm({ ...input, callId: 'call_2', callerNumber: '919812345678' }),
    ]),
  ).toEqual(['queued', 'queued']);
  expect(graph.posts).toHaveLength(0);
  await Promise.all([a.runPending(), b.runPending()]);
  expect(graph.posts).toHaveLength(1);
  const message = await db.prisma.message.findUniqueOrThrow({
    where: { providerMessageId: 'wamid.receipt_123' },
  });
  expect(message.status).toBe('SENT');
  const metadata = message.metadata as { flowToken: string; intakeId: string; routeKey: string };
  expect(metadata.intakeId).toBe(input.intakeId);
  expect(metadata.routeKey).toBe(createHash('sha256').update(JSON.stringify(config)).digest('base64url'));
  expect(metadata.flowToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(graph.posts[0]).toEqual({
    url: 'https://graph.facebook.com/v25.0/101/messages',
    payload: {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919812345678',
      type: 'template',
      template: {
        name: config.templateName,
        language: { code: 'en_US' },
        components: [
          {
            type: 'button',
            sub_type: 'flow',
            index: '0',
            parameters: [{ type: 'action', action: { flow_token: metadata.flowToken } }],
          },
        ],
      },
    },
  });
  const reply = { ...config, callerNumber: input.callerNumber, flowToken: metadata.flowToken };
  expect(await a.findDetailsFormRequest(reply)).toEqual({
    messageId: message.id,
    conversationId: message.conversationId,
    intakeId: input.intakeId,
  });
  expect(await a.findDetailsFormRequest({ ...reply, callerNumber: '+919876543210' })).toBeNull();
  expect(await a.findDetailsFormRequest({ ...reply, businessId: 'elsewhere' })).toBeNull();
  expect(await a.findDetailsFormRequest({ ...reply, phoneNumberId: '555' })).toBeNull();
  expect(await b.queueDetailsForm(input)).toBe('sent');
  await b.runPending();
  expect(graph.posts).toHaveLength(1);
});

test('an unbound Flow or sender is unavailable without sending', async () => {
  const graph = provider({ flowId: '444' });
  const handoff = createChintuWhatsAppHandoff(db.prisma, meta, { ...config, http: graph.http });
  const data = { ...input, intakeId: 'intake_wrong_flow' };
  expect(await handoff.queueDetailsForm(data)).toBe('queued');
  await handoff.runPending();
  expect(await handoff.queueDetailsForm(data)).toBe('unavailable');
  const wrongSender = createChintuWhatsAppHandoff(db.prisma, meta, {
    ...config,
    phoneNumberId: '123',
    http: graph.http,
  });
  expect(await wrongSender.queueDetailsForm({ ...input, intakeId: 'intake_wrong_sender' })).toBe(
    'unavailable',
  );
  expect(graph.posts).toHaveLength(0);
});

test('a lost send receipt is recorded as unknown and never triggers another send', async () => {
  const graph = provider({ receipt: false });
  const handoff = createChintuWhatsAppHandoff(db.prisma, meta, { ...config, http: graph.http });
  const data = { ...input, intakeId: 'intake_receipt_lost' };
  expect(await handoff.queueDetailsForm(data)).toBe('queued');
  await handoff.runPending();
  expect(await handoff.queueDetailsForm(data)).toBe('unknown');
  await handoff.runPending();
  expect(graph.posts).toHaveLength(1);
});

test('temporary verification failures defer a send and resume from the durable queue', async () => {
  const broken = provider({ templateResponse: 503 });
  const first = createChintuWhatsAppHandoff(db.prisma, meta, { ...config, http: broken.http });
  const data = { ...input, intakeId: 'intake_verify_retry' };
  expect(await first.queueDetailsForm(data)).toBe('queued');
  await first.runPending();
  const row = await db.prisma.message.findFirstOrThrow({
    where: { metadata: { path: ['intakeId'], equals: data.intakeId } },
  });
  expect(row.status).toBe('QUEUED');
  expect(row.metadata).toMatchObject({ phase: 'pending', attempts: 1 });
  expect(broken.posts).toHaveLength(0);
  // Move the persisted deadline forward without waiting for the worker's retry delay.
  const metadata = row.metadata as Record<string, string | number>;
  await db.prisma.message.update({
    where: { id: row.id },
    data: { metadata: { ...metadata, nextAttempt: 0 } },
  });
  const restored = provider({ receipt: false });
  const restart = createChintuWhatsAppHandoff(db.connect(), meta, { ...config, http: restored.http });
  await restart.runPending();
  expect(restored.posts).toHaveLength(1);
  expect(await restart.queueDetailsForm(data)).toBe('unknown');
});

const tamilRoute = {
  flowId: '505',
  templateName: 'chintu_details_tamil',
  templateLanguage: 'ta',
} as const;
const localeRoutes = { ta: tamilRoute };

test('checks an approved locale before enqueue and rechecks its exact pinned route after restart', async () => {
  const data = { ...input, intakeId: 'intake_tamil', language: 'ta' as const };
  const graph = provider({ route: tamilRoute, receiptId: 'wamid.receipt_tamil' });
  const first = createChintuWhatsAppHandoff(db.prisma, meta, { ...config, localeRoutes, http: graph.http });
  expect(await first.queueDetailsForm(data)).toBe('queued');
  expect(graph.posts).toHaveLength(0);
  const stored = await db.prisma.message.findFirstOrThrow({
    where: { metadata: { path: ['intakeId'], equals: data.intakeId } },
  });
  expect(stored.metadata).toMatchObject({
    language: 'ta',
    routeKey: createHash('sha256')
      .update(JSON.stringify({ ...config, ...tamilRoute }))
      .digest('base64url'),
  });
  expect(await first.queueDetailsForm({ ...data, language: 'en' })).toBe('unavailable');
  const restart = createChintuWhatsAppHandoff(db.connect(), meta, {
    ...config,
    localeRoutes,
    http: graph.http,
  });
  await restart.runPending();
  expect(graph.posts).toHaveLength(1);
  expect(graph.requests.filter((url) => url.includes('/message_templates'))).toHaveLength(2);
  expect(graph.posts[0]?.payload.template).toMatchObject({
    name: tamilRoute.templateName,
    language: { code: 'ta' },
  });
  expect(await restart.queueDetailsForm(data)).toBe('sent');
});

test('does not enqueue caller locales without their own approved route', async () => {
  const missing = provider();
  const handoff = createChintuWhatsAppHandoff(db.prisma, meta, {
    ...config,
    localeRoutes,
    http: missing.http,
  });
  for (const language of ['as', 'or', 'hi'] as const) {
    expect(await handoff.queueDetailsForm({ ...input, intakeId: `unbound_${language}`, language })).toBe(
      'unavailable',
    );
  }
  expect(missing.requests).toHaveLength(0);

  for (const [name, graph] of [
    ['different_language', provider({ route: tamilRoute, templateLanguage: 'en_US' })],
    ['different_flow', provider({ route: tamilRoute, flowId: config.flowId })],
    ['different_owner', provider({ route: tamilRoute, flowOwner: '303' })],
    ['draft_flow', provider({ route: tamilRoute, flowStatus: 'DRAFT' })],
    ['pending_template', provider({ route: tamilRoute, templateStatus: 'PENDING' })],
  ] as const) {
    const variant = createChintuWhatsAppHandoff(db.prisma, meta, {
      ...config,
      localeRoutes,
      http: graph.http,
    });
    const intakeId = `intake_${name}`;
    expect(await variant.queueDetailsForm({ ...input, intakeId, language: 'ta' })).toBe('unavailable');
    expect(
      await db.prisma.message.count({ where: { metadata: { path: ['intakeId'], equals: intakeId } } }),
    ).toBe(0);
    expect(graph.posts).toHaveLength(0);
  }
});

test('does not send if approval is revoked after queuing the exact locale', async () => {
  const data = { ...input, intakeId: 'intake_tamil_revoked', language: 'ta' as const };
  const approved = provider({ route: tamilRoute });
  const first = createChintuWhatsAppHandoff(db.prisma, meta, {
    ...config,
    localeRoutes,
    http: approved.http,
  });
  expect(await first.queueDetailsForm(data)).toBe('queued');
  const revoked = provider({ route: tamilRoute, templateStatus: 'REJECTED' });
  const restart = createChintuWhatsAppHandoff(db.connect(), meta, {
    ...config,
    localeRoutes,
    http: revoked.http,
  });
  await restart.runPending();
  expect(revoked.posts).toHaveLength(0);
  expect(await restart.queueDetailsForm(data)).toBe('unavailable');
});

test('never substitutes a changed Flow for a queued locale asset', async () => {
  const data = { ...input, intakeId: 'intake_tamil_reconfigured', language: 'ta' as const };
  const original = provider({ route: tamilRoute });
  const first = createChintuWhatsAppHandoff(db.prisma, meta, {
    ...config,
    localeRoutes,
    http: original.http,
  });
  expect(await first.queueDetailsForm(data)).toBe('queued');

  const changed = { ...tamilRoute, flowId: '909' };
  const graph = provider({ route: changed });
  const restart = createChintuWhatsAppHandoff(db.connect(), meta, {
    ...config,
    localeRoutes: { ta: changed },
    http: graph.http,
  });
  await restart.runPending();
  expect(graph.requests).toHaveLength(0);
  expect(await restart.queueDetailsForm(data)).toBe('unavailable');
  const row = await db.prisma.message.findFirstOrThrow({
    where: { metadata: { path: ['intakeId'], equals: data.intakeId } },
  });
  expect(row.failureMessage).toBe('form_handoff_expired_or_reconfigured');
});
