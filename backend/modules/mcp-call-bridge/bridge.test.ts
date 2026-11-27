import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { createPrismaClient, type PrismaClient } from '../../lib/prisma';
import { createCallingBridgeClient, loadCallingBridgeConfig, type CallingBridgeFetch } from './client';
import { createCallingReadBridge } from './index';
import { syncCallingFeed } from './reconcile';

const origin = 'https://calls.example.test';
const apiKey = 'test-only-authenticated-key';
const active = {
  business_id: 'business-a',
  tenant_id: 'tenant-a',
  phone_number: '+919900000010',
  read_transcript: true,
};
const second = {
  business_id: 'business-b',
  tenant_id: 'tenant-b',
  phone_number: '+919900000020',
  read_transcript: true,
};
const now = new Date();
const stamp = (minutesBefore: number) => new Date(now.getTime() - minutesBefore * 60_000).toISOString();
const row = {
  id: 'same-remote-call-id',
  direction: 'INBOUND',
  fromNumber: '+919900000030',
  toNumber: active.phone_number,
  remoteNumber: '+919900000030',
  displayName: 'Caller',
  status: 'COMPLETED',
  disconnectReason: 'NO_ANSWER',
  ringingAt: stamp(10),
  completedAt: stamp(9),
  createdAt: stamp(10),
  updatedAt: stamp(9),
  aiTranscript: 'Never expose from history by default',
};

let prisma: PrismaClient;

beforeAll(async () => {
  prisma = createPrismaClient('file::memory:?cache=shared');
  for (const migration of ['20261120094952_init', '20261120190400_mcp_call_bridge']) {
    const source = new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url);
    for (const statement of (await readFile(source, 'utf8')).split(';'))
      if (statement.trim()) await prisma.$executeRawUnsafe(statement);
  }
  for (const business of [active, second]) {
    const user = await prisma.user.create({
      data: { email: `${business.business_id}@example.test`, passwordHash: 'test' },
    });
    await prisma.business.create({
      data: { id: business.business_id, name: business.business_id, userId: user.id },
    });
  }
});

afterAll(async () => {
  await prisma?.$disconnect();
});

test('rejects ambiguous server bindings and non-origin endpoints', () => {
  expect(loadCallingBridgeConfig({})).toBeNull();
  const env = {
    D10_LITE_CALLING_BRIDGE_URL: origin,
    D10_LITE_CALLING_BRIDGE_API_KEY: apiKey,
    D10_LITE_CALLING_BRIDGE_BINDINGS: JSON.stringify([active]),
  };
  expect(loadCallingBridgeConfig(env)?.bindings).toEqual([active]);
  expect(() =>
    loadCallingBridgeConfig({ ...env, D10_LITE_CALLING_BRIDGE_URL: `${origin}/redirect` }),
  ).toThrow();
  expect(() =>
    loadCallingBridgeConfig({
      ...env,
      D10_LITE_CALLING_BRIDGE_BINDINGS: JSON.stringify([
        active,
        { ...second, phone_number: active.phone_number },
      ]),
    }),
  ).toThrow();
});

test('verifies an active number, walks a stable tenant window, and reconciles monotonically without cross-tenant IDs', async () => {
  let latest = row;
  let paginated = true;
  let numberMatches = true;
  const paths: string[] = [];
  const http: CallingBridgeFetch = async (url, request) => {
    expect(url.origin).toBe(origin);
    expect(request.method).toBe('GET');
    expect(request.redirect).toBe('error');
    expect(new Headers(request.headers).get('authorization')).toBe(`Bearer ${apiKey}`);
    paths.push(url.pathname);
    const tenant = url.pathname.split('/')[3];
    const binding = tenant === active.tenant_id ? active : second;
    if (url.pathname.endsWith('/number'))
      return Response.json({
        number: { phoneNumber: numberMatches ? binding.phone_number : second.phone_number, status: 'ACTIVE' },
      });
    expect(url.searchParams.get('direction')).toBe('INBOUND');
    if (url.searchParams.get('cursor'))
      return Response.json({
        calls: [
          { ...row, id: 'older', createdAt: stamp(60), toNumber: active.phone_number.slice(1) },
          { ...row, id: 'wrong-number', createdAt: stamp(61), toNumber: second.phone_number },
        ],
        nextCursor: null,
      });
    return Response.json({ calls: [latest], nextCursor: paginated ? 'cursor1' : null });
  };
  const config = { origin, apiKey, bindings: [active, second] };
  const client = createCallingBridgeClient(config, http);
  const bridge = createCallingReadBridge({ config, http })!;
  await syncCallingFeed(prisma, origin, client, active, now);
  expect(await bridge.getCallingReadiness(prisma, active.business_id)).toMatchObject({
    inbound: false,
    coverage: 'synchronizing',
    covered_through: null,
  });
  await syncCallingFeed(prisma, origin, client, active, now);
  expect(await bridge.getCallingReadiness(prisma, active.business_id)).toMatchObject({
    inbound: true,
    coverage: 'verified',
    covered_through: now.toISOString(),
  });
  const first = await prisma.call.findFirstOrThrow({
    where: { businessId: active.business_id, createdAt: new Date(row.createdAt) },
    include: { events: true },
  });
  expect(first).toMatchObject({
    direction: 'INBOUND',
    status: 'COMPLETED',
    disconnectReason: 'NO_ANSWER',
    answeredAt: null,
    provider: 'calling-service',
  });
  expect(first.events).toHaveLength(1);
  expect(JSON.stringify(first)).not.toContain('Never expose from history');
  expect(await prisma.call.count({ where: { businessId: active.business_id } })).toBe(2);
  expect(await prisma.call.count({ where: { businessId: second.business_id } })).toBe(0);

  paginated = false;
  latest = { ...row, status: 'RINGING', updatedAt: stamp(8) };
  await syncCallingFeed(prisma, origin, client, active, now);
  await syncCallingFeed(prisma, origin, client, active, now);
  const replay = await prisma.call.findUniqueOrThrow({ where: { id: first.id }, include: { events: true } });
  expect(replay).toMatchObject({ status: 'COMPLETED', disconnectReason: 'NO_ANSWER' });
  expect(replay.events).toHaveLength(2);
  latest = { ...row, toNumber: second.phone_number };
  await syncCallingFeed(prisma, origin, client, second, now);
  const other = await prisma.call.findFirstOrThrow({ where: { businessId: second.business_id } });
  expect(other.id).not.toBe(first.id);
  expect(other.providerCallId).not.toBe(first.providerCallId);
  expect(paths.every((path) => path.startsWith('/v1/tenants/tenant-'))).toBe(true);

  numberMatches = false;
  await expect(syncCallingFeed(prisma, origin, client, active, now)).rejects.toMatchObject({
    code: 'inbound_number_unverified',
  });
  expect(await bridge.getCallingReadiness(prisma, active.business_id)).toMatchObject({
    inbound: false,
    coverage: 'inbound_unavailable',
  });
  await expect(
    syncCallingFeed(prisma, origin, client, { ...active, tenant_id: 'wrong-tenant' }, now),
  ).rejects.toMatchObject({ code: 'binding_changed' });
});

test('an invalid first-time number check leaves the business available for corrected mapping', async () => {
  const user = await prisma.user.create({ data: { email: 'more@example.test', passwordHash: 'test' } });
  const business = await prisma.business.create({ data: { name: 'New business', userId: user.id } });
  const bad = {
    business_id: business.id,
    tenant_id: 'tenant-c',
    phone_number: '+919900000099',
    read_transcript: false,
  };
  const corrected = { ...bad, phone_number: '+919900000090' };
  const http: CallingBridgeFetch = async (url) =>
    url.pathname.endsWith('/number')
      ? Response.json({ number: { phoneNumber: corrected.phone_number, status: 'ACTIVE' } })
      : Response.json({ calls: [], nextCursor: null });
  const client = createCallingBridgeClient({ origin, apiKey, bindings: [bad] }, http);
  await expect(syncCallingFeed(prisma, origin, client, bad, now)).rejects.toMatchObject({
    code: 'inbound_number_unverified',
  });
  expect(await prisma.callBridgeFeed.findUnique({ where: { businessId: business.id } })).toBeNull();
  await syncCallingFeed(prisma, origin, client, corrected, now);
  expect(await prisma.callBridgeFeed.findUnique({ where: { businessId: business.id } })).toMatchObject({
    expectedPhone: corrected.phone_number,
  });
});

test('requests voice data only through an opted-in business binding with provider permission', async () => {
  let consent = 'NO_RESPONSE';
  let voiceRequests = 0;
  const http: CallingBridgeFetch = async (url) => {
    expect(url.pathname.startsWith('/v1/tenants/tenant-a/')).toBe(true);
    if (url.pathname.endsWith('/number'))
      return Response.json({ number: { phoneNumber: active.phone_number, status: 'ACTIVE' } });
    voiceRequests++;
    return Response.json({
      call: {
        callId: row.id,
        status: 'COMPLETED',
        summary: null,
        transcript: 'Caller: Please ask the owner to call back.',
        recordingConsentStatus: consent,
      },
    });
  };
  const config = { origin, apiKey, bindings: [active, second] };
  const bridge = createCallingReadBridge({ config, http })!;
  const projection = await prisma.callBridgeProjection.findFirstOrThrow({
    where: { businessId: active.business_id, externalCallId: row.id },
  });
  expect(await bridge.getCallSummary(prisma, second.business_id, projection.callId)).toMatchObject({
    summary_status: 'unavailable',
  });
  expect(voiceRequests).toBe(0);
  const denied = await bridge.getCallSummary(prisma, active.business_id, projection.callId);
  expect(denied).toMatchObject({ summary_status: 'unavailable', summary: null });
  expect(JSON.stringify(denied)).not.toContain('Please ask the owner');
  consent = 'ACCEPTED';
  expect(await bridge.getCallSummary(prisma, active.business_id, projection.callId)).toMatchObject({
    summary_status: 'available',
    recording_consent_status: 'ACCEPTED',
    transcript: 'Caller: Please ask the owner to call back.',
  });
  const noPermission = createCallingReadBridge({
    config: { ...config, bindings: [{ ...active, read_transcript: false }] },
    http,
  })!;
  expect(await noPermission.getCallSummary(prisma, active.business_id, projection.callId)).toMatchObject({
    summary_status: 'unavailable',
  });
  expect(voiceRequests).toBe(2);
});
