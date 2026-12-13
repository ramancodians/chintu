import { expect, test } from 'bun:test';
import { once } from 'node:events';
import express from 'express';
import jwt from 'jsonwebtoken';
import { FEATURES } from '../../../shared/features';
import { postgresTestDatabase } from '../../test/postgres';
import { resolveBusinessTimezone } from '../business/hours';
import * as businessTools from '../business/mcp-tools';
import * as paymentTools from '../payments/mcp-tools';
import { addLocalDays, isoWeekdayOf, localDateOf } from '../business/time';
import { mountMcp } from './mount';

test('a mobile booking uses the chosen tenant and only commits the reviewed operation once', async () => {
  const fixture = await postgresTestDatabase();
  const prisma = fixture.prisma;
  const app = express();
  app.use(express.json());
  const secret = 'disposable-workspace-booking-test';
  mountMcp(app, prisma, secret, {
    contributions: [businessTools, paymentTools],
    resolveTimezone: resolveBusinessTimezone,
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected test server');
    const base = `http://127.0.0.1:${address.port}/api/mcp/session`;
    const user = await prisma.user.create({
      data: { email: 'owner@example.test', passwordHash: 'fixture', isVerified: true },
    });
    const stranger = await prisma.user.create({
      data: { email: 'other@example.test', passwordHash: 'fixture', isVerified: true },
    });
    const primary = await prisma.business.create({ data: { name: 'Primary', userId: user.id } });
    const chosen = await prisma.business.create({ data: { name: 'Secondary', userId: user.id } });
    const foreign = await prisma.business.create({ data: { name: 'Other owner', userId: stranger.id } });
    await prisma.user.update({ where: { id: user.id }, data: { businessId: primary.id } });
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + jwt.sign({ userId: user.id }, secret),
    };
    const url = (id: string) => base + '/businesses/' + id + '/tools';
    expect((await fetch(url(foreign.id), { headers })).status).toBe(403);
    expect((await fetch(url(chosen.id))).status).toBe(401);
    const invoke = async (id: string, name: string, args = {}) => {
      const res = await fetch(url(id) + '/' + name, {
        method: 'POST',
        headers,
        body: JSON.stringify({ arguments: args }),
      });
      expect(res.status).toBe(200);
      return res.json() as Promise<{ result?: Record<string, any>; error?: { code: string } }>;
    };
    const businessId = chosen.id,
      timezone = 'Asia/Kolkata',
      day = addLocalDays(localDateOf(new Date(), timezone), 3);
    await prisma.businessFeature.createMany({
      data: FEATURES.map(({ id: featureId }) => ({
        businessId,
        featureId,
        paidThrough: new Date(Date.now() + 3600000),
      })),
    });
    await prisma.businessSettings.create({
      data: {
        businessId,
        timezone,
        hoursConfiguredAt: new Date(),
        weeklyHours: { create: [{ isoWeekday: isoWeekdayOf(day), startMinute: 540, endMinute: 720 }] },
      },
    });
    const customer = await prisma.customer.create({
      data: {
        businessId,
        customerNumber: 1,
        name: 'Fixture customer',
        nameKey: 'fixture customer',
        createdBy: user.id,
      },
    });
    const service = await prisma.service.create({
      data: { businessId, name: 'Consultation', nameKey: 'consultation', durationMinutes: 30 },
    });
    const context = await invoke(businessId, 'get_connection_context');
    expect(context.result?.business.id).toBe(businessId);
    const customers = await invoke(businessId, 'search_customers');
    expect(customers.result?.customers[0].id).toBe(customer.id);
    expect((await invoke(businessId, 'list_services')).result?.services[0].id).toBe(service.id);
    const slots = await invoke(businessId, 'find_booking_slots', {
      service_id: service.id,
      from_local_date: day,
      to_local_date: day,
    });
    const start = slots.result?.slots[0].start_at_utc;
    expect(start).toBeString();
    const prepared = await invoke(businessId, 'prepare_booking', {
      customer_id: customer.id,
      service_id: service.id,
      start_at_utc: start,
      idempotency_key: 'mobile-fixture-booking',
    });
    expect(prepared.result?.preview.customer_name).toBe(customer.name);
    expect(prepared.result?.preview.start_at_utc).toBe(start);
    expect(await prisma.booking.count()).toBe(0);
    const history = (id: string, operation = '') =>
      fetch(base + '/businesses/' + id + '/activity' + (operation ? '/' + operation : ''), { headers });
    const seeded = await prisma.mcpOperation.findFirstOrThrow({ where: { businessId } });
    await prisma.mcpOperation.createMany({
      data: [
        { ...seeded, id: crypto.randomUUID(), grantId: 'other-grant' },
        { ...seeded, id: crypto.randomUUID(), clientId: 'unrelated-client', idempotencyKey: 'other-client' },
        { ...seeded, id: crypto.randomUUID(), subjectUserId: stranger.id, idempotencyKey: 'other-subject' },
        { ...seeded, id: crypto.randomUUID(), action: 'PAYMENT_LINK_CREATE', idempotencyKey: 'payment' },
      ].map(({ result, ...row }) => ({ ...row, command: {}, preview: {} })),
    });
    type History = {items: Array<{ action: string; status: string }>};
    const before = ((await (await history(businessId)).json()) as History).items;
    expect(before.map((item: { action: string }) => item.action).sort()).toEqual([
      'BOOKING_CREATE',
      'PAYMENT_LINK_CREATE',
    ]);
    expect(
      before.every(
        (item: Record<string, unknown>) =>
          item.status === 'pending' && !('command' in item) && !('preview' in item),
      ),
    ).toBe(true);
    expect((await history(primary.id, seeded.id)).status).toBe(404);
    expect((await history(foreign.id)).status).toBe(403);
    const confirm = {
      operation_id: prepared.result?.operation_id,
      operation_token: prepared.result?.operation_token,
    };
    expect((await invoke(primary.id, 'commit_operation', confirm)).error).toBeDefined();
    const executed = await invoke(businessId, 'commit_operation', confirm);
    expect(executed.result?.result.booking.service_name).toBe(service.name);
    expect(executed.result?.receipt_id).toBeString();
    const after = ((await (await history(businessId, seeded.id)).json()) as History).items;
    expect(after).toHaveLength(1);
    expect(after[0]?.status).toBe('executed');
    expect((await invoke(businessId, 'commit_operation', confirm)).result?.replayed).toBe(true);
    expect(await prisma.booking.count({ where: { businessId } })).toBe(1);
  } finally {
    server.closeAllConnections();
    server.close();
    await fixture.close();
  }
}, 60000);
