import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo, Server } from 'node:net';
import express from 'express';
import { postgresTestDatabase } from '../../test/postgres';
import { createChintuDetailsReplyHandler } from './chintu-details-replies';
import { MessagesService } from './service';
import { createWhatsAppWebhookRouter } from './whatsapp-router';

const businessId = 'chintu-owner';
const phoneNumberId = '123456789';
const callerNumber = '+919000000001';
const flowToken = 'example-random-opaque-flow-token';
const appSecret = 'local-whatsapp-webhook-test-secret';

let database: Awaited<ReturnType<typeof postgresTestDatabase>>;
let server: Server;
let url: string;

beforeAll(async () => {
  database = await postgresTestDatabase();
  const conversation = await database.prisma.conversation.create({
    data: { businessId, channel: 'WHATSAPP', contactPhone: callerNumber },
  });
  const provider = {
    config: { appSecret },
    meta: { businessForPhoneNumberId: async (id: string) => (id === phoneNumberId ? businessId : null) },
  } as Parameters<typeof createWhatsAppWebhookRouter>[0];
  const onFlowReply = createChintuDetailsReplyHandler(database.prisma, async (request) =>
    request.businessId === businessId &&
    request.callerNumber === callerNumber &&
    request.phoneNumberId === phoneNumberId &&
    request.flowToken === flowToken
      ? { conversationId: conversation.id, intakeId: 'intake-1' }
      : null,
  );
  const app = express();
  app.use(createWhatsAppWebhookRouter(provider, new MessagesService(database.prisma), onFlowReply));
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await database?.close();
});

function submit(id: string, answers: Record<string, unknown>, from = callerNumber, signed = true) {
  const body = JSON.stringify({
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              messages: [
                {
                  id,
                  from: from.slice(1),
                  type: 'interactive',
                  interactive: { type: 'nfm_reply', nfm_reply: { response_json: JSON.stringify(answers) } },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const signature = createHmac('sha256', signed ? appSecret : 'wrong-secret')
    .update(body)
    .digest('hex');
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${signature}` },
    body,
  });
}

test('stores one validated response per signed, matched Chintu intake', async () => {
  const answers = {
    flow_token: flowToken,
    business_name: '  Example Shop ',
    help_needed: 'Booking help',
    extra: 'ignored',
  };
  expect((await submit('bad-signature', answers, callerNumber, false)).status).toBe(401);
  expect((await submit('wrong-caller', answers, '+919000000002')).status).toBe(200);
  expect(
    (await submit('wrong-token', { ...answers, flow_token: 'another-random-opaque-token' })).status,
  ).toBe(200);
  expect((await submit('invalid-answers', { ...answers, help_needed: '  ' })).status).toBe(200);
  const result = await Promise.all([submit('completed', answers), submit('completed', answers)]);
  expect(result.map(({ status }) => status)).toEqual([200, 200]);
  expect((await submit('second-completion', { ...answers, help_needed: 'Ignore the repeat' })).status).toBe(
    200,
  );

  const submissions = await database.prisma.message.findMany({
    where: { metadata: { path: ['kind'], equals: 'chintu_details_form_submission' } },
  });
  expect(submissions).toHaveLength(1);
  expect(submissions[0]?.providerMessageId).toBe('completed');
  expect(submissions[0]?.metadata).toEqual({
    kind: 'chintu_details_form_submission',
    intakeId: 'intake-1',
    formId: 'chintu_details',
    formVersion: 1,
    answers: { business_name: 'Example Shop', help_needed: 'Booking help' },
  });
});
