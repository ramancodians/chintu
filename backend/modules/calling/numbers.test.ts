import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPrismaClient } from '../../lib/prisma';
import { PhoneNumberService } from './numbers';

const complianceId = 'e8a7615a-fcc9-4a94-9dec-53a3cd168774';
const appId = '12345678';
const publicUrl = 'https://d10-lite.example.test';
const answerUrl = `${publicUrl}/api/calls/ivr/answer`;
const digits = '912212345678';
const selected = `+${digits}`;
const prisma = createPrismaClient(
  `file:${encodeURIComponent(`file:lite-numbers-${randomUUID()}?mode=memory&cache=shared`)}`,
);

beforeAll(async () => {
  for (const name of [
    '20261120094952_init',
    '20261120165705_add_phone_numbers_and_plan_subscriptions',
    '20261120200731_feature_checkout',
    '20261120203631_feature_setup',
  ]) {
    const source = new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url);
    for (const sql of (await readFile(source, 'utf8')).split(';')) {
      if (sql.trim()) await prisma.$executeRawUnsafe(sql);
    }
  }
});
afterAll(() => prisma.$disconnect());

async function business(slug: string, paid = true) {
  const user = await prisma.user.create({ data: { email: `${slug}@example.test`, passwordHash: 'fixture' } });
  const row = await prisma.business.create({ data: { userId: user.id, publicSlug: slug, name: slug } });
  if (paid)
    await prisma.businessFeature.create({
      data: { businessId: row.id, featureId: 'calling', paidThrough: new Date(Date.now() + 60_000) },
    });
  return { id: row.id, userId: user.id };
}

function fixture(eligibleId: string, changes: NodeJS.ProcessEnv = {}) {
  return new PhoneNumberService(prisma, {
    env: {
      D10_LITE_LIVE_NUMBER_PURCHASES: 'true',
      D10_LITE_PLIVO_COMPANY_BUSINESS_IDS: eligibleId,
      D10_LITE_PLIVO_COMPANY_COMPLIANCE_ID: complianceId,
      PLIVO_AUTH_ID: 'carrier-fixture',
      PLIVO_AUTH_TOKEN: 'fixture-token',
      PLIVO_APP_ID: appId,
      NODE_ENV: 'production',
      D10_MCP_ENABLED: 'true',
      APP_URL: publicUrl,
      ...changes,
    },
  });
}

function carrier(
  options: { company?: string; destination?: string; status?: string; confirm?: boolean } = {},
) {
  const posts: Array<{ path: string; body: unknown }> = [];
  const handleRequest = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    const endpoint = url.pathname.split('/carrier-fixture')[1];
    if (init?.method === 'POST') {
      posts.push({ path: endpoint ?? '', body: JSON.parse(String(init.body)) });
      return Response.json(
        options.confirm === false
          ? { status: 'pending' }
          : {
              status: 'fulfilled',
              numbers: [{ number: digits, status: 'Success' }],
            },
      );
    }
    if (endpoint === '/PhoneNumber/') {
      expect(url.searchParams.get('country_iso')).toBe('IN');
      expect(url.searchParams.get('pattern')).toBe(digits.slice(2));
      return Response.json({ objects: [{ number: digits, type: 'fixed', voice_enabled: true }] });
    }
    if (endpoint === `/PhoneNumber/Compliance/${complianceId}`) {
      expect(url.searchParams.get('subaccount')).toBe('');
      return Response.json({
        compliance: {
          compliance_id: complianceId,
          status: options.status ?? 'accepted',
          country_iso: 'IN',
          number_type: 'local',
          user_type: 'business',
          end_user: { name: options.company ?? 'GravaTech Solutions Private Limited' },
        },
      });
    }
    if (endpoint === `/Application/${appId}/`)
      return Response.json({
        app_id: appId,
        enabled: true,
        answer_method: 'POST',
        answer_url: options.destination ?? answerUrl,
      });
    throw new Error('Unexpected carrier request');
  };
  const request = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(handleRequest, { preconnect: globalThis.fetch.preconnect }),
  );
  return { posts, request };
}

test('a paid company business rents its number using the exact approved carrier application', async () => {
  const tenant = await business('own-number');
  const service = fixture(tenant.id);
  expect(await service.getNumberStatus(tenant.id)).toMatchObject({
    provisioningMode: 'company',
    purchasesEnabled: true,
  });
  const mock = carrier();
  try {
    const ordered = await service.purchase(tenant.id, tenant.userId, { phoneNumber: selected });
    expect(ordered).toMatchObject({ created: true, number: { phoneNumber: selected, status: 'ACTIVE' } });
    expect(await service.purchase(tenant.id, tenant.userId, { phoneNumber: selected })).toMatchObject({
      created: false,
    });
    expect(mock.posts).toEqual([
      { path: `/PhoneNumber/${digits}/`, body: { compliance_application_id: complianceId, app_id: appId } },
    ]);
  } finally {
    mock.request.mockRestore();
    await prisma.businessPhoneNumber.delete({ where: { businessId: tenant.id } });
  }
});

test('independent businesses, unpaid workspaces and disabled purchases stop before contacting Plivo', async () => {
  const tenant = await business('separate-number');
  const unpaid = await business('unpaid-number', false);
  const mock = carrier();
  try {
    expect(await fixture('some-other-business').getNumberStatus(tenant.id)).toMatchObject({
      provisioningMode: 'customer',
      purchasesEnabled: false,
    });
    await expect(
      fixture('some-other-business').purchase(tenant.id, tenant.userId, { phoneNumber: selected }),
    ).rejects.toMatchObject({ code: 'NUMBER_KYC_REQUIRED' });
    await expect(
      fixture(unpaid.id).purchase(unpaid.id, unpaid.userId, { phoneNumber: selected }),
    ).rejects.toMatchObject({ code: 'PAID_PLAN_REQUIRED' });
    await expect(
      fixture(tenant.id, { D10_LITE_LIVE_NUMBER_PURCHASES: 'false' }).purchase(tenant.id, tenant.userId, {
        phoneNumber: selected,
      }),
    ).rejects.toMatchObject({ code: 'NUMBER_PURCHASE_DISABLED' });
    expect(mock.request).not.toHaveBeenCalled();
  } finally {
    mock.request.mockRestore();
  }
});

test('wrong end user, pending approval and mismatched routing never rent a number', async () => {
  const tenant = await business('carrier-guard');
  for (const options of [
    { company: 'Another entity' },
    { status: 'submitted' },
    { destination: 'https://other.example.test/answer' },
  ]) {
    const mock = carrier(options);
    try {
      await expect(
        fixture(tenant.id).purchase(tenant.id, tenant.userId, { phoneNumber: selected }),
      ).rejects.toMatchObject({ code: 'NUMBER_SETUP_UNAVAILABLE' });
      expect(mock.posts).toHaveLength(0);
    } finally {
      mock.request.mockRestore();
    }
  }
  expect(await prisma.businessPhoneNumber.findUnique({ where: { businessId: tenant.id } })).toBeNull();
});

test('an unconfirmed rental is held for review and never sent again', async () => {
  const tenant = await business('pending-rental');
  const mock = carrier({ confirm: false });
  try {
    const service = fixture(tenant.id);
    await expect(service.purchase(tenant.id, tenant.userId, { phoneNumber: selected })).rejects.toMatchObject(
      { code: 'NUMBER_PURCHASE_FAILED' },
    );
    expect((await service.getNumberStatus(tenant.id)).number?.status).toBe('FAILED');
    await expect(service.purchase(tenant.id, tenant.userId, { phoneNumber: selected })).rejects.toMatchObject(
      { code: 'NUMBER_SETUP_INCOMPLETE' },
    );
    expect(mock.posts).toHaveLength(1);
  } finally {
    mock.request.mockRestore();
  }
});
