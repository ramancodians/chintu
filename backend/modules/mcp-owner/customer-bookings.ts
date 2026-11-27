import { z } from 'zod';
import type { McpDb, McpModuleContribution } from '../mcp/contracts';
import { McpDomainError } from '../mcp/contracts';
import {
  ACTIVE_STATUSES,
  getBooking,
  getCustomer,
  lockBusiness,
  presentBooking,
  readBusinessHours,
  resolveBusinessTimezone,
  setBookingStatusInTx,
  updateCustomer,
} from '../business';
import { scheduleAllows, specialWindows } from '../business/availability';
import { parseCustomerPhone } from '../business/customers';
import { addLocalDays, localDateOf, startOfLocalDay } from '../business/time';
import { customerPaymentActivity } from '../mcp-sales';
import { checkRevision, id, idempotencyKey, limit, localDate, operation, revision, tool } from './tools';

const customerChange = z.strictObject({
  customer_id: id,
  name: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().min(1).max(70).nullable().optional(),
  email: z.email().max(254).nullable().optional(),
});
const bookingChange = z.strictObject({
  booking_id: id,
  status: z.enum(['CONFIRMED', 'COMPLETED', 'NO_SHOW']),
});
const hourChange = z.strictObject({
  local_date: localDate,
  windows: z
    .array(
      z.strictObject({
        start_minute: z.number().int().min(0).max(1439),
        end_minute: z.number().int().min(1).max(1440),
      }),
    )
    .max(12)
    .nullable()
    .describe('Use [] to close, or null to restore normal hours.'),
  website_notice: z.string().trim().min(1).max(240).nullable().optional(),
});
const customerScopes = ['biz:customers:write', 'biz:customers:read'] as const;
const bookingScopes = ['biz:bookings:write', 'biz:bookings:read'] as const;
const hoursScopes = ['biz:business:write', 'biz:bookings:read'] as const;

async function checkCustomerPhone(
  db: McpDb,
  businessId: string,
  customerId: string,
  proposed?: string | null,
) {
  if (proposed === undefined || proposed === null) return null;
  const phone = parseCustomerPhone(proposed);
  if (
    phone &&
    (await db.customer.findFirst({
      where: { businessId, phone: phone.e164, id: { not: customerId }, status: 'ACTIVE' },
      select: { id: true },
    }))
  )
    throw new McpDomainError(
      'POSSIBLE_DUPLICATE',
      'This phone belongs to another active customer. Review the two records.',
    );
  return phone;
}

function checkOutcome(current: string, next: z.output<typeof bookingChange>['status'], startsAt: Date) {
  if (current === next) return;
  if (current !== 'SCHEDULED' && current !== 'CONFIRMED')
    throw new McpDomainError('INVALID_STATE', 'Only scheduled or confirmed bookings can be changed here.');
  if (next !== 'CONFIRMED' && startsAt > new Date())
    throw new McpDomainError(
      'INVALID_STATE',
      'A completed visit or no-show can be recorded after the scheduled start.',
    );
}

async function specialHoursPreview(
  db: McpDb,
  businessId: string,
  timezone: string,
  input: z.output<typeof hourChange>,
) {
  const hours = await readBusinessHours(db, businessId);
  if (!hours) throw new McpDomainError('INVALID_STATE', 'Set the normal business hours first.');
  if (input.local_date < localDateOf(new Date(), timezone))
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose today or a future local date.');
  if (input.windows === null && input.website_notice)
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'Restoring regular hours also removes the date-specific notice.',
    );
  const proposed =
    input.windows === null
      ? hours.weekly_windows.map(({ iso_weekday, start_minute, end_minute }) => ({
          isoWeekday: iso_weekday,
          startMinute: start_minute,
          endMinute: end_minute,
        }))
      : specialWindows(input.local_date, input.windows);
  const [saved, bookings] = await Promise.all([
    db.businessSpecialHours.findUnique({
      where: { businessId_localDate: { businessId, localDate: input.local_date } },
    }),
    db.booking.findMany({
      where: {
        businessId,
        status: { in: [...ACTIVE_STATUSES] },
        startsAt: {
          gte: startOfLocalDay(input.local_date, timezone),
          lt: startOfLocalDay(addLocalDays(input.local_date, 1), timezone),
        },
      },
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        updatedAt: true,
        staff: { select: { bufferMinutes: true } },
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    }),
  ]);
  const affected = bookings.filter(
    (booking) =>
      !scheduleAllows(
        {
          windows: proposed,
          leave: [],
          bufferMinutes: booking.staff?.bufferMinutes ?? 0,
        },
        timezone,
        booking.startsAt,
        booking.endsAt,
      ),
  );
  const bookingVersions = affected.map((booking) => `${booking.id}/${booking.updatedAt.toISOString()}`);
  return { saved, affected, bookingVersions, weeklyVersion: hours.updated_at };
}

const customerTools = [
  tool(
    {
      name: 'get_customer_activity',
      scope: 'biz:customers:read',
      description:
        'Read a customer’s linked visits, conversations, and invoice payments from scopes this connection can access.',
    },
    z.strictObject({ customer_id: id, limit }),
    async ({ prisma, principal }, input) => {
      const { businessId, scopes, timezone } = principal;
      const customer = await getCustomer(prisma, businessId, input.customer_id);
      const take = input.limit ?? 15;
      const [bookings, conversations, paymentActivity] = await Promise.all([
        scopes.includes('biz:bookings:read')
          ? prisma.booking.findMany({
              where: { businessId, customerId: customer.id },
              orderBy: [{ startsAt: 'desc' }, { id: 'desc' }],
              take,
              select: { id: true, startsAt: true, status: true, service: { select: { name: true } } },
            })
          : null,
        scopes.includes('biz:communications:read')
          ? prisma.conversation.findMany({
              where: { businessId, customerId: customer.id },
              orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
              take,
              select: { id: true, channel: true, status: true, lastMessageAt: true },
            })
          : null,
        scopes.includes('biz:billing:read')
          ? customerPaymentActivity(prisma, businessId, customer.id, take)
          : null,
      ]);
      return {
        customer: { id: customer.id, name: customer.name },
        timezone,
        bookings,
        conversations,
        payment_activity: paymentActivity,
        payment_linkage: 'Explicit customer and invoice links only.',
      };
    },
  ),
  tool(
    {
      name: 'prepare_customer_update',
      scope: customerScopes[0],
      requiredScopes: [customerScopes[1]],
      description:
        'Preview updates to an existing customer’s name, phone, or email. Confirm before committing.',
    },
    customerChange.extend({ idempotency_key: idempotencyKey }),
    async (context, input) => {
      const { prisma, principal } = context;
      const { customer_id, idempotency_key, ...changes } = input;
      if (!Object.keys(changes).length)
        throw new McpDomainError('INVALID_ARGUMENT', 'Provide a customer change.');
      const customer = await getCustomer(prisma, principal.businessId, customer_id);
      const phone = await checkCustomerPhone(prisma, principal.businessId, customer.id, changes.phone);
      const before = {
        name: customer.name,
        phone: customer.phone,
        phone_extension: customer.phoneExt,
        email: customer.email,
      };
      return context.prepareOperation({
        action: 'OWNER_CUSTOMER_UPDATE',
        command: { customer_id, ...changes, expected: customer.updatedAt.toISOString() },
        preview: {
          customer_id,
          before,
          after: {
            ...before,
            ...changes,
            ...(changes.phone !== undefined
              ? { phone: phone?.e164 ?? null, phone_extension: phone?.ext ?? null }
              : {}),
          },
        },
        idempotencyKey: idempotency_key,
      });
    },
    { write: true },
  ),
  tool(
    {
      name: 'prepare_booking_status',
      scope: bookingScopes[0],
      requiredScopes: [bookingScopes[1]],
      description: 'Preview recording a confirmation, completed visit, or no-show for an existing booking.',
    },
    bookingChange.extend({ idempotency_key: idempotencyKey }),
    async (context, input) => {
      const row = await getBooking(context.prisma, context.principal.businessId, input.booking_id);
      checkOutcome(row.status, input.status, row.startsAt);
      return context.prepareOperation({
        action: 'OWNER_BOOKING_STATUS',
        command: {
          booking_id: row.id,
          status: input.status,
          expected: row.updatedAt.toISOString(),
          schedule_version: row.scheduleVersion,
        },
        preview: { booking: presentBooking(row, context.principal.timezone), new_status: input.status },
        idempotencyKey: input.idempotency_key,
      });
    },
    { write: true },
  ),
  tool(
    {
      name: 'prepare_business_special_hours',
      scope: hoursScopes[0],
      requiredScopes: [hoursScopes[1]],
      ownerOnly: true,
      description:
        'Preview temporary business hours for one local date and identify bookings that need a separate change.',
    },
    hourChange.extend({ idempotency_key: idempotencyKey }),
    async (context, input) => {
      const { prisma, principal } = context;
      const timezone = await resolveBusinessTimezone(prisma, principal.businessId);
      const { idempotency_key, ...changes } = input;
      const { saved, affected, bookingVersions, weeklyVersion } = await specialHoursPreview(
        prisma,
        principal.businessId,
        timezone,
        changes,
      );
      return context.prepareOperation({
        action: 'OWNER_SPECIAL_HOURS',
        command: {
          ...changes,
          timezone,
          expected: saved?.updatedAt.toISOString() ?? null,
          conflicting_booking_versions: bookingVersions,
          expected_weekly_hours: weeklyVersion,
        },
        preview: {
          ...changes,
          timezone,
          affected_bookings: affected.map(({ id: bookingId, startsAt }) => ({
            id: bookingId,
            starts_at: startsAt.toISOString(),
          })),
          existing_bookings: 'Existing bookings stay in place until individually rescheduled or cancelled.',
        },
        idempotencyKey: idempotency_key,
      });
    },
    { write: true },
  ),
];

export const customerBookingMcp: McpModuleContribution = {
  mcpTools: customerTools,
  mcpOperations: [
    operation(
      'OWNER_CUSTOMER_UPDATE',
      customerScopes,
      customerChange.extend({ expected: revision }),
      async (tx, principal, { customer_id, expected, ...changes }) => {
        const customer = await getCustomer(tx, principal.businessId, customer_id);
        checkRevision(customer.updatedAt, expected);
        await checkCustomerPhone(tx, principal.businessId, customer_id, changes.phone);
        const row = await updateCustomer(tx, principal.businessId, customer_id, changes);
        return {
          customer: {
            id: row.id,
            name: row.name,
            phone: row.phone,
            phone_extension: row.phoneExt,
            email: row.email,
          },
        };
      },
    ),
    operation(
      'OWNER_BOOKING_STATUS',
      bookingScopes,
      bookingChange.extend({ expected: revision, schedule_version: z.number().int() }),
      async (tx, principal, input) => {
        const row = await getBooking(tx, principal.businessId, input.booking_id);
        checkRevision(row.updatedAt, input.expected);
        checkOutcome(row.status, input.status, row.startsAt);
        const updated =
          row.status === input.status
            ? row
            : await setBookingStatusInTx(tx, {
                businessId: principal.businessId,
                bookingId: row.id,
                status: input.status,
                requireActive: true,
                expectedUpdatedAt: input.expected,
                expectedScheduleVersion: input.schedule_version,
              });
        return { booking: presentBooking(updated, principal.timezone) };
      },
    ),
    operation(
      'OWNER_SPECIAL_HOURS',
      hoursScopes,
      hourChange.extend({
        expected: revision.nullable(),
        expected_weekly_hours: revision,
        timezone: z.string(),
        conflicting_booking_versions: z.array(z.string()),
      }),
      async (tx, principal, input) => {
        const { businessId, subjectUserId } = principal;
        await lockBusiness(tx, businessId);
        const timezone = await resolveBusinessTimezone(tx, businessId);
        const { saved, bookingVersions, weeklyVersion } = await specialHoursPreview(
          tx,
          businessId,
          timezone,
          input,
        );
        checkRevision(saved?.updatedAt, input.expected);
        if (
          timezone !== input.timezone ||
          weeklyVersion !== input.expected_weekly_hours ||
          JSON.stringify(bookingVersions) !== JSON.stringify(input.conflicting_booking_versions)
        )
          throw new McpDomainError('STALE_PREVIEW', 'Hours or bookings changed. Review an updated preview.');
        const where = { businessId_localDate: { businessId, localDate: input.local_date } };
        if (input.windows === null) {
          if (saved) await tx.businessSpecialHours.delete({ where });
        } else {
          const data = {
            windows: input.windows,
            notice: input.website_notice ?? null,
            updatedBy: subjectUserId,
          };
          await tx.businessSpecialHours.upsert({
            where,
            create: { ...data, businessId, localDate: input.local_date },
            update: data,
          });
        }
        return {
          local_date: input.local_date,
          timezone,
          windows: input.windows,
          website_notice: input.website_notice ?? null,
          affected_booking_count: bookingVersions.length,
        };
      },
      true,
    ),
  ],
};
