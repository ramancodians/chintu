import { expect, test } from 'bun:test';
import { once } from 'node:events';
import express from 'express';
import jwt from 'jsonwebtoken';
import { appointmentFlow } from '../../../packages/core/examples/whatsapp-appointment-flow';
import {
  action,
  data,
  field,
  flow,
  metaComponent,
  screen,
  ui,
} from '../../../packages/core/src/whatsapp-flow-ui';
import { flowDocument, WhatsAppFlowManager } from './whatsapp-flows';
import { createWhatsAppRouter } from './whatsapp-router';

const owner = '123';
const flowId = '456';
const token = 'synthetic-graph-credential';

test('builds reusable native controls, actions, data bindings and conditional screens', () => {
  expect<unknown>(flowDocument.parse(appointmentFlow)).toEqual(appointmentFlow);
  expect(appointmentFlow.version).toBe('7.3');
  expect(field('name')).toBe('${form.name}');
  expect(data('date')).toBe('${data.date}');
  expect(appointmentFlow.screens[0]?.layout.children).toContainEqual(
    ui.footer('Review request', {
      name: 'navigate',
      next: { type: 'screen', name: 'REVIEW' },
      payload: { name: field('name'), date: field('date'), reason: field('reason') },
    }),
  );
  expect(appointmentFlow.screens[1]?.terminal).toBe(true);
  expect(metaComponent('OtherMetaControl', { label: 'Documented by Meta' })).toEqual({
    type: 'OtherMetaControl',
    label: 'Documented by Meta',
  });

  const screens = [screen('END', [ui.footer('Finish', action.dataExchange())], { terminal: true })];
  expect(flow(screens, { endpoint: { routing: { END: [] } } }).data_api_version).toBe('4.0');
  expect(() => flow(screens, { endpoint: { routing: { END: ['MISSING'] } } })).toThrow('existing screen');
  expect(() => flow([...screens, ...screens])).toThrow('uniquely named');
});

test('manages a Flow on the connected WABA with explicit actions and no message sends', async () => {
  const requests: Array<{ url: URL; options: RequestInit }> = [];
  const http = async (url: URL, options: RequestInit) => {
    requests.push({ url, options });
    if (url.pathname.endsWith('/flows') && options.method === 'GET') {
      return Response.json({
        data: [{ id: flowId, name: 'Appointment', status: 'DRAFT' }],
        paging: {
          next: `https://graph.facebook.com/123/flows?access_token=${token}`,
          cursors: { after: 'cursor' },
        },
      });
    }
    if (url.pathname.endsWith('/flows')) return Response.json({ id: flowId });
    if (url.searchParams.get('fields') === 'preview.invalidate(false)') {
      return Response.json({
        preview: { preview_url: 'https://business.facebook.com/flow-preview', expires_at: 1800000000 },
      });
    }
    if (options.method === 'GET') {
      return Response.json({ id: flowId, status: 'DRAFT', whatsapp_business_account: { id: owner } });
    }
    return Response.json({ success: true });
  };
  const manager = new WhatsAppFlowManager({
    wabaId: owner,
    accessToken: token,
    graphApiVersion: 'v25.0',
    http,
  });
  expect((await manager.list({ after: 'prior' })).nextCursor).toBe('cursor');
  expect(requests[0]?.url.searchParams.get('after')).toBe('prior');
  expect(await manager.get(flowId)).toEqual({ id: flowId, status: 'DRAFT' });
  expect(
    await manager.create({ name: 'Appointment', categories: ['APPOINTMENT_BOOKING'], clone_flow_id: flowId }),
  ).toEqual({ id: flowId });
  await manager.update(flowId, { name: 'Appointment request' });
  await manager.upload(flowId, appointmentFlow);
  expect((await manager.preview(flowId)).preview_url).toBe('https://business.facebook.com/flow-preview');
  await manager.publish(flowId);
  await manager.deprecate(flowId);
  await manager.delete(flowId);

  const writes = requests.filter(({ options }) => options.method !== 'GET');
  expect(writes.map(({ url, options }) => `${options.method} ${url.pathname}`)).toEqual([
    `POST /v25.0/${owner}/flows`,
    `POST /v25.0/${flowId}`,
    `POST /v25.0/${flowId}/assets`,
    `POST /v25.0/${flowId}/publish`,
    `POST /v25.0/${flowId}/deprecate`,
    `DELETE /v25.0/${flowId}`,
  ]);
  expect(JSON.parse(String(writes[0]?.options.body))).not.toHaveProperty('publish');
  const asset = writes[2]?.options.body;
  expect(asset).toBeInstanceOf(FormData);
  if (!(asset instanceof FormData)) throw new Error('Expected a multipart Flow JSON asset');
  expect(asset.get('name')).toBe('flow.json');
  expect(asset.get('asset_type')).toBe('FLOW_JSON');
  const file = asset.get('file');
  if (!(file instanceof Blob)) throw new Error('Expected Flow JSON file');
  expect(JSON.parse(await file.text())).toEqual(appointmentFlow);
  expect(
    requests.every(
      ({ url, options }) => url.origin === 'https://graph.facebook.com' && options.redirect === 'error',
    ),
  ).toBe(true);
});

test('fails closed on cross-WABA and missing ownership before every provider mutation', async () => {
  for (const whatsappBusinessAccount of [{ id: '999' }, undefined]) {
    const methods: Array<string | undefined> = [];
    const manager = new WhatsAppFlowManager({
      wabaId: owner,
      accessToken: token,
      graphApiVersion: 'v25.0',
      http: async (_url, options) => {
        methods.push(options.method);
        return Response.json({ id: flowId, whatsapp_business_account: whatsappBusinessAccount });
      },
    });
    for (const use of [
      () => manager.get(flowId),
      () => manager.preview(flowId),
      () => manager.create({ name: 'Clone', categories: ['OTHER'], clone_flow_id: flowId }),
      () => manager.update(flowId, { name: 'Changed' }),
      () => manager.upload(flowId, appointmentFlow),
      () => manager.publish(flowId),
      () => manager.deprecate(flowId),
      () => manager.delete(flowId),
    ]) {
      await expect(use()).rejects.toMatchObject({ status: 404 });
    }
    expect(methods).toEqual(Array(8).fill('GET'));
  }
});

test('keeps provider errors actionable without returning Graph bodies or credentials', async () => {
  const manager = new WhatsAppFlowManager({
    wabaId: owner,
    accessToken: token,
    graphApiVersion: 'v25.0',
    http: async () =>
      Response.json({ error: { code: 100, error_subcode: 21, message: token } }, { status: 400 }),
  });
  await expect(manager.list()).rejects.toMatchObject({ status: 400, providerCode: 100, providerSubcode: 21 });
  await expect(manager.list()).rejects.not.toThrow(token);
});

test('requires a signed-in owner and refuses Flow management when two businesses share a WABA', async () => {
  let resolvedCredentials = false;
  const prisma = {
    user: { findUnique: async () => ({ businessId: 'business' }) },
    business: {
      findFirst: async ({ where }: { where: { userId: string } }) =>
        where.userId === 'owner' ? { id: 'business' } : null,
    },
    whatsAppAccount: { findFirst: async () => ({ id: 'other-business-account' }) },
  } as unknown as Parameters<typeof createWhatsAppRouter>[0];
  const providers = {
    config: { graphApiVersion: 'v25.0' },
    meta: {
      status: async () => ({ status: 'CONNECTED', wabaId: owner }),
      credentialsFor: async () => {
        resolvedCredentials = true;
        return null;
      },
    },
  } as unknown as Parameters<typeof createWhatsAppRouter>[2];
  const secret = 'local-test-only';
  const app = express();
  app.use('/api/messages/whatsapp', createWhatsAppRouter(prisma, secret, providers));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a test socket address');
    const url = `http://127.0.0.1:${address.port}/api/messages/whatsapp/meta/flows`;
    const as = (userId: string) => ({ headers: { Authorization: `Bearer ${jwt.sign({ userId }, secret)}` } });
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, as('staff'))).status).toBe(404);
    const shared = await fetch(url, as('owner'));
    expect(shared.status).toBe(409);
    expect(await shared.json()).toMatchObject({ error: expect.stringContaining('dedicated') });
    expect(resolvedCredentials).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
