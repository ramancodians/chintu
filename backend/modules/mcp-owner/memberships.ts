import { z } from 'zod';
import type { McpDb, McpModuleContribution } from '../mcp/contracts';
import { McpDomainError } from '../mcp/contracts';
import { getCustomer, lockBusiness } from '../business';
import { scheduleAllows, validateWeeklyWindows } from '../business/availability';
import { addLocalDays, localDateOf } from '../business/time';
import {
  checkRevision,
  dateRange,
  id,
  idempotencyKey,
  instant,
  limit,
  localDate,
  operation,
  revision,
  tool,
} from './tools';

const name = z.string().trim().min(1).max(120);
const memberScopes = ['biz:customers:write', 'biz:customers:read'] as const;
const classScopes = ['biz:bookings:write', 'biz:bookings:read'] as const;
const membershipInput = z.strictObject({
  customer_id: id,
  plan_name: name,
  starts_on: localDate,
  ends_on_exclusive: localDate,
  included_visits: z.number().int().min(1).max(1000).nullable().optional(),
});
const classInput = z.strictObject({
  class_id: id.optional(),
  name,
  location_id: id.nullable().optional(),
  start_at: instant,
  end_at: instant,
  capacity: z.number().int().min(1).max(500),
});
const enrollmentInput = z.strictObject({ class_id: id, customer_id: id, enrolled: z.boolean() });

async function getClass(db: McpDb, businessId: string, classId: string) {
  const row = await db.ownerClass.findFirst({
    where: { id: classId, businessId },
    include: { _count: { select: { attendees: true } } },
  });
  if (!row) throw new McpDomainError('NOT_FOUND', 'Class not found in this business.');
  return row;
}

function checkClassTime(start: Date, end: Date) {
  if (start <= new Date() || end <= start || end.getTime() - start.getTime() > 8 * 3600_000)
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose a future class of up to eight hours.');
}

async function validateClass(db: McpDb, businessId: string, input: z.output<typeof classInput>) {
  const start = new Date(input.start_at);
  const end = new Date(input.end_at);
  checkClassTime(start, end);
  const existing = input.class_id ? await getClass(db, businessId, input.class_id) : null;
  const locationId = input.location_id === undefined ? existing?.locationId : input.location_id;
  if (locationId) {
    const location = await db.ownerLocation.findFirst({
      where: { businessId, id: locationId },
      select: { timezone: true, weeklyHours: true },
    });
    if (!location) throw new McpDomainError('NOT_FOUND', 'Location not found in this business.');
    const savedHours = z
      .array(z.object({ iso_weekday: z.number(), start_minute: z.number(), end_minute: z.number() }))
      .parse(location.weeklyHours);
    const windows = savedHours.length
      ? validateWeeklyWindows(
          savedHours.map((row) => ({
            isoWeekday: row.iso_weekday,
            startMinute: row.start_minute,
            endMinute: row.end_minute,
          })),
        )
      : [];
    if (!scheduleAllows({ windows, leave: [], bufferMinutes: 0 }, location.timezone, start, end))
      throw new McpDomainError('SCHEDULE_CONFLICT', 'The class falls outside the location hours.');
  }
  if (existing && existing._count.attendees > input.capacity)
    throw new McpDomainError('INVALID_STATE', 'Capacity cannot fall below the number of enrolled customers.');
  if (
    existing?._count.attendees &&
    (+existing.startsAt !== +start ||
      +existing.endsAt !== +end ||
      (input.location_id !== undefined && input.location_id !== existing.locationId))
  )
    throw new McpDomainError(
      'INVALID_STATE',
      'Remove or move existing enrollments before changing the class time or location.',
    );
  return { start, end, existing };
}

async function validateEnrollment(db: McpDb, businessId: string, input: z.output<typeof enrollmentInput>) {
  const [row, customer] = await Promise.all([
    getClass(db, businessId, input.class_id),
    getCustomer(db, businessId, input.customer_id),
  ]);
  if (row.startsAt <= new Date())
    throw new McpDomainError('INVALID_STATE', 'Enrollment is closed once a class starts.');
  const existing = await db.ownerClassAttendee.findUnique({
    where: { classId_customerId: { classId: row.id, customerId: customer.id } },
    select: { classId: true },
  });
  if (input.enrolled && !existing && (customer.status !== 'ACTIVE' || row._count.attendees >= row.capacity))
    throw new McpDomainError('INVALID_STATE', 'The class is full or the customer is inactive.');
  return { row, customer, enrolled: Boolean(existing) };
}

async function getMembershipChange(
  db: McpDb,
  businessId: string,
  timezone: string,
  input: z.output<typeof membershipInput>,
) {
  const { from, to } = dateRange(input.starts_on, input.ends_on_exclusive, timezone, 730);
  const [customer, existing] = await Promise.all([
    getCustomer(db, businessId, input.customer_id),
    db.ownerCustomerMembership.findUnique({
      where: {
        businessId_customerId_planName: {
          businessId,
          customerId: input.customer_id,
          planName: input.plan_name,
        },
      },
    }),
  ]);
  if (customer.status !== 'ACTIVE' || to <= new Date())
    throw new McpDomainError('INVALID_STATE', 'Choose an active customer and a future expiration.');
  if (existing && (to <= existing.endsAt || from > existing.endsAt))
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'The renewal must extend the existing term without a gap. Use a new plan for a separate term.',
    );
  return { from: existing?.startsAt ?? from, to, customer, existing };
}

export const membershipsMcp: McpModuleContribution = {
  mcpTools: [
    tool(
      {
        name: 'list_class_availability',
        scope: 'biz:bookings:read',
        description: 'List upcoming classes and available seats from recorded enrollments.',
      },
      z.strictObject({
        location_id: id.optional(),
        from_local_date: localDate.optional(),
        to_local_date_exclusive: localDate.optional(),
        limit,
      }),
      async ({ prisma, principal }, input) => {
        const location = input.location_id
          ? await prisma.ownerLocation.findFirst({
              where: { businessId: principal.businessId, id: input.location_id },
              select: { timezone: true },
            })
          : null;
        if (input.location_id && !location)
          throw new McpDomainError('NOT_FOUND', 'Location not found in this business.');
        const timezone = location?.timezone ?? principal.timezone;
        const start = input.from_local_date ?? localDateOf(new Date(), timezone);
        const { from, to } = dateRange(
          start,
          input.to_local_date_exclusive ?? addLocalDays(start, 14),
          timezone,
          60,
        );
        const take = input.limit ?? 25;
        const rows = await prisma.ownerClass.findMany({
          where: {
            businessId: principal.businessId,
            locationId: input.location_id,
            startsAt: { gte: from, lt: to },
          },
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
          take: take + 1,
          include: { _count: { select: { attendees: true } } },
        });
        return {
          timezone,
          classes: rows.slice(0, take).map(({ _count, ...row }) => ({
            ...row,
            available_seats: Math.max(0, row.capacity - _count.attendees),
          })),
          truncated: rows.length > take,
        };
      },
    ),
    tool(
      {
        name: 'prepare_class_update',
        scope: classScopes[0],
        requiredScopes: [classScopes[1]],
        description: 'Preview a new class or an update to its time, location and seat count.',
      },
      classInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...change } = input;
        const { existing } = await validateClass(context.prisma, context.principal.businessId, change);
        return context.prepareOperation({
          action: 'OWNER_CLASS_UPDATE',
          command: { ...change, expected: existing?.updatedAt.toISOString() ?? null },
          preview: { before: existing, proposed: change },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
    tool(
      {
        name: 'prepare_class_enrollment',
        scope: classScopes[0],
        requiredScopes: [classScopes[1], 'biz:customers:read'],
        description: 'Preview adding or releasing a customer’s seat in an upcoming class.',
      },
      enrollmentInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...change } = input;
        const { row, customer, enrolled } = await validateEnrollment(
          context.prisma,
          context.principal.businessId,
          change,
        );
        return context.prepareOperation({
          action: 'OWNER_CLASS_ENROLLMENT',
          command: { ...change, expected: row.updatedAt.toISOString(), previously_enrolled: enrolled },
          preview: {
            class: row.name,
            start_at: row.startsAt,
            customer: customer.name,
            enrolled: input.enrolled,
          },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
    tool(
      {
        name: 'get_customer_membership_status',
        scope: 'biz:customers:read',
        description: 'Read a customer’s membership dates and recorded visit allowance.',
      },
      z.strictObject({ customer_id: id }),
      async ({ prisma, principal }, input) => {
        const customer = await getCustomer(prisma, principal.businessId, input.customer_id);
        const rows = await prisma.ownerCustomerMembership.findMany({
          where: { businessId: principal.businessId, customerId: customer.id },
          orderBy: [{ endsAt: 'desc' }, { id: 'asc' }],
          take: 51,
        });
        const now = new Date();
        return {
          customer: { id: customer.id, name: customer.name },
          memberships: rows.slice(0, 50).map((row) => ({
            ...row,
            status: row.endsAt <= now ? 'EXPIRED' : row.startsAt > now ? 'UPCOMING' : 'ACTIVE',
            visit_usage: null,
          })),
          truncated: rows.length > 50,
        };
      },
    ),
    tool(
      {
        name: 'prepare_customer_membership_renewal',
        scope: memberScopes[0],
        requiredScopes: [memberScopes[1]],
        description:
          'Preview recording a new or extended customer membership term without charging the customer.',
      },
      membershipInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...change } = input;
        const { from, to, customer, existing } = await getMembershipChange(
          context.prisma,
          context.principal.businessId,
          context.principal.timezone,
          change,
        );
        return context.prepareOperation({
          action: 'OWNER_MEMBERSHIP_RENEWAL',
          command: {
            ...change,
            expected: existing?.updatedAt.toISOString() ?? null,
            expected_timezone: context.principal.timezone,
          },
          preview: {
            customer: customer.name,
            plan: input.plan_name,
            current_end: existing?.endsAt ?? null,
            starts_on: localDateOf(from, context.principal.timezone),
            ends_on_exclusive: localDateOf(to, context.principal.timezone),
            included_visits:
              input.included_visits === undefined
                ? (existing?.includedVisits ?? null)
                : input.included_visits,
          },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
  ],
  mcpOperations: [
    operation(
      'OWNER_CLASS_UPDATE',
      classScopes,
      classInput.extend({ expected: revision.nullable() }),
      async (tx, principal, input) => {
        await lockBusiness(tx, principal.businessId);
        const { start, end, existing } = await validateClass(tx, principal.businessId, input);
        checkRevision(existing?.updatedAt, input.expected);
        const data = {
          name: input.name,
          locationId: input.location_id,
          startsAt: start,
          endsAt: end,
          capacity: input.capacity,
        };
        const row = existing
          ? await tx.ownerClass.update({ where: { id: existing.id }, data })
          : await tx.ownerClass.create({ data: { ...data, businessId: principal.businessId } });
        return { class: row };
      },
    ),
    operation(
      'OWNER_CLASS_ENROLLMENT',
      [...classScopes, 'biz:customers:read'],
      enrollmentInput.extend({ expected: revision, previously_enrolled: z.boolean() }),
      async (tx, principal, input) => {
        await lockBusiness(tx, principal.businessId);
        const { row, customer, enrolled } = await validateEnrollment(tx, principal.businessId, input);
        checkRevision(row.updatedAt, input.expected);
        if (enrolled !== input.previously_enrolled)
          throw new McpDomainError('STALE_PREVIEW', 'Enrollment changed. Prepare a fresh preview.');
        const where = { classId_customerId: { classId: row.id, customerId: customer.id } };
        if (input.enrolled && !enrolled)
          await tx.ownerClassAttendee.create({ data: where.classId_customerId });
        else if (!input.enrolled && enrolled) await tx.ownerClassAttendee.delete({ where });
        return {
          class_id: row.id,
          customer_id: customer.id,
          enrolled: input.enrolled,
          available_seats: row.capacity - row._count.attendees + Number(enrolled) - Number(input.enrolled),
        };
      },
    ),
    operation(
      'OWNER_MEMBERSHIP_RENEWAL',
      memberScopes,
      membershipInput.extend({ expected: revision.nullable(), expected_timezone: name }),
      async (tx, principal, input) => {
        if (input.expected_timezone !== principal.timezone)
          throw new McpDomainError(
            'STALE_PREVIEW',
            'The business timezone changed. Prepare a fresh preview.',
          );
        const { from, to, existing } = await getMembershipChange(
          tx,
          principal.businessId,
          principal.timezone,
          input,
        );
        checkRevision(existing?.updatedAt, input.expected);
        const data = { startsAt: from, endsAt: to, includedVisits: input.included_visits };
        const row = existing
          ? await tx.ownerCustomerMembership.update({ where: { id: existing.id }, data })
          : await tx.ownerCustomerMembership.create({
              data: {
                ...data,
                businessId: principal.businessId,
                customerId: input.customer_id,
                planName: input.plan_name,
              },
            });
        return { membership: row };
      },
    ),
  ],
};
