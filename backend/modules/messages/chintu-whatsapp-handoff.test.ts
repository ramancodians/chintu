import { afterAll, beforeAll, expect, test } from 'bun:test';
import { postgresTestDatabase } from '../../test/postgres';
import { createChintuWhatsAppHandoff } from './chintu-whatsapp-handoff';

let db: Awaited<ReturnType<typeof postgresTestDatabase>>;

beforeAll(async () => {
  db = await postgresTestDatabase();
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
  flowId = config.flowId,
  flowStatus = 'PUBLISHED',
  receipt = true,
  templateResponse = 200,
}: {
  flowId?: string;
  flowStatus?: string;
  receipt?: boolean;
  templateResponse?: number;
} = {}) {
  const posts: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const http = async (url: URL, options: RequestInit): Promise<Response> => {
    expect(url.origin).toBe('https://graph.facebook.com');
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer test-token');
    if (url.pathname === '/v25.0/333')
      return Response.json({
        id: '333',
        name: 'Chintu details form',
        status: flowStatus,
        whatsapp_business_account: { id: account.wabaId },
      });
    if (url.pathname === '/v25.0/202/message_templates') {
      expect(url.searchParams.get('name')).toBe(config.templateName);
      return Response.json(
        {
          data: [
            {
              name: config.templateName,
              language: config.templateLanguage,
              status: 'APPROVED',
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
    return receipt
      ? Response.json({ messages: [{ id: 'wamid.receipt_123' }] })
      : Response.json({}, { status: 502 });
  };
  return { http, posts };
}

test('queues one approved Flow template, saves a receipt and scopes its callback token', async () => {
  const graph = provider();
  const a = createChintuWhatsAppHandoff(db.prisma, meta, { ...config, http: graph.http });
  const b = createChintuWhatsAppHandoff(db.connect(), meta, { ...config, http: graph.http });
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
  const metadata = message.metadata as { flowToken: string; intakeId: string };
  expect(metadata.intakeId).toBe(input.intakeId);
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
