/**
 * Booking lifecycle. Port of D10 routes/bookings.ts (POST/PATCH/status), booking-status.ts
 * (applyBookingStatus) and the MCP executor in modules/mcp/domain.ts. Every write takes the business lock,
 * then re-checks availability with the same engine the picker uses (`requireBookingSlot`), then bumps
 * `scheduleVersion` whenever time, staff or re-booking changes.
 */
import type { Booking, BookingStatus, Prisma } from '../../generated/prisma/client';
import { BusinessError, type BusinessDb } from './errors';
import { ACTIVE_STATUSES, lockBusiness } from './hours';
import { getCustomer } from './customers';
import { getBookableService } from './services';
import { requireBookingSlot } from './slots';
import { describeSlot, toOffsetIso } from './time';

export const BOOKING_STATUSES = ['SCHEDULED', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'NO_SHOW'] as const;
export const isActiveStatus = (status: BookingStatus) =>
  (ACTIVE_STATUSES as readonly string[]).includes(status);

export const bookingInclude = {
  customer: { select: { id: true, name: true, customerNumber: true } },
  staff: { select: { id: true, name: true } },
  service: { select: { id: true, name: true } },
} as const;
export type BookingRow = Prisma.BookingGetPayload<{ include: typeof bookingInclude }>;

/** UTC instants plus offset-bearing local times in an explicit timezone. */
export function presentBooking(row: Booking & Partial<BookingRow>, timezone = row.businessTimezone) {
  return {
    id: row.id,
    customer_id: row.customerId,
    customer_name: row.customer?.name ?? null,
    staff_id: row.staffId,
    staff_name: row.staff?.name ?? null,
    service_id: row.serviceId,
    service_name: row.service?.name ?? null,
    status: row.status,
    start_at_utc: row.startsAt.toISOString(),
    end_at_utc: row.endsAt.toISOString(),
    start_at_local: toOffsetIso(row.startsAt, timezone),
    end_at_local: toOffsetIso(row.endsAt, timezone),
    timezone,
    business_timezone: row.businessTimezone,
    local_description: describeSlot(row.startsAt, row.endsAt, timezone),
    reason: row.reason,
    cancellation_reason: row.cancellationReason,
    schedule_version: row.scheduleVersion,
    updated_at: row.updatedAt.toISOString(),
  };
}

export async function getBooking(db: BusinessDb, businessId: string, bookingId: string): Promise<BookingRow> {
  const row = await db.booking.findFirst({
    where: { id: bookingId, businessId },
    include: bookingInclude,
  });
  if (!row) throw new BusinessError('NOT_FOUND', 'Booking not found in this business.');
  return row;
}

export interface ListBookingsOptions {
  from?: Date;
  to?: Date;
  customerId?: string;
  staffId?: string;
  status?: BookingStatus | BookingStatus[];
  /** Keyset cursor: (startsAt, id) of the last row of the previous page. */
  after?: { startsAt: Date; id: string };
  limit: number;
}

export async function listBookings(db: BusinessDb, businessId: string, options: ListBookingsOptions) {
  const rows = await db.booking.findMany({
    where: {
      businessId,
      ...(options.customerId ? { customerId: options.customerId } : {}),
      ...(options.staffId ? { staffId: options.staffId } : {}),
      ...(options.status
        ? { status: Array.isArray(options.status) ? { in: options.status } : options.status }
        : {}),
      startsAt: { ...(options.from ? { gte: options.from } : {}), ...(options.to ? { lt: options.to } : {}) },
      ...(options.after
        ? {
            OR: [
              { startsAt: { gt: options.after.startsAt } },
              { startsAt: options.after.startsAt, id: { gt: options.after.id } },
            ],
          }
        : {}),
    },
    include: bookingInclude,
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take: options.limit + 1,
  });
  return { rows: rows.slice(0, options.limit), hasMore: rows.length > options.limit };
}

async function businessTimezone(tx: BusinessDb, businessId: string, expected?: string) {
  const settings = await tx.businessSettings.findUnique({
    where: { businessId },
    select: { timezone: true },
  });
  if (!settings)
    throw new BusinessError('INVALID_STATE', 'Configure business hours before scheduling bookings.');
  if (expected !== undefined && settings.timezone !== expected)
    throw new BusinessError('STALE_PREVIEW', 'Business timezone changed. Prepare a new operation.');
  return settings.timezone;
}

function checkExpected(
  current: Booking,
  expected: { expectedUpdatedAt?: string; expectedScheduleVersion?: number },
) {
  if (
    (expected.expectedUpdatedAt !== undefined &&
      current.updatedAt.toISOString() !== expected.expectedUpdatedAt) ||
    (expected.expectedScheduleVersion !== undefined &&
      current.scheduleVersion !== expected.expectedScheduleVersion)
  )
    throw new BusinessError('STALE_PREVIEW', 'The booking changed after it was read. Refresh and try again.');
}

async function requireDispatchCleared(tx: BusinessDb, booking: Booking) {
  const job = await tx.ownerFieldJob.findFirst({
    where: {
      businessId: booking.businessId,
      bookingId: booking.id,
      status: { in: ['ASSIGNED', 'EN_ROUTE', 'ON_SITE'] },
    },
    select: { id: true },
  });
  if (job)
    throw new BusinessError('SCHEDULE_CONFLICT', 'Complete or cancel the linked dispatch job first.', {
      job_id: job.id,
    });
}

export interface BookInput {
  businessId: string;
  customerId: string;
  staffId?: string | null;
  serviceId?: string | null;
  start: Date;
  end: Date;
  reason?: string | null;
  createdBy: string;
  idempotencyKey?: string;
  /** Prepared operations pin the business timezone they were previewed in. */
  expectedBusinessTimezone?: string;
}

/** Book inside a transaction. A replayed idempotency key returns the existing booking. */
export async function createBookingInTx(tx: BusinessDb, input: BookInput): Promise<BookingRow> {
  if (input.idempotencyKey) {
    const existing = await tx.booking.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: bookingInclude,
    });
    if (existing) {
      if (existing.businessId !== input.businessId)
        throw new BusinessError('CONFLICT', 'Idempotency key already used.');
      return existing;
    }
  }
  await lockBusiness(tx, input.businessId);
  const timezone = await businessTimezone(tx, input.businessId, input.expectedBusinessTimezone);
  await getCustomer(tx, input.businessId, input.customerId);
  if (input.serviceId) await getBookableService(tx, input.businessId, input.serviceId);
  await requireBookingSlot(tx, {
    businessId: input.businessId,
    staffId: input.staffId,
    start: input.start,
    end: input.end,
  });
  return await tx.booking.create({
    data: {
      businessId: input.businessId,
      customerId: input.customerId,
      staffId: input.staffId ?? null,
      serviceId: input.serviceId ?? null,
      startsAt: input.start,
      endsAt: input.end,
      status: 'SCHEDULED',
      businessTimezone: timezone,
      reason: input.reason?.trim() || null,
      idempotencyKey: input.idempotencyKey,
      createdBy: input.createdBy,
    },
    include: bookingInclude,
  });
}

export interface RescheduleInput {
  businessId: string;
  bookingId: string;
  start: Date;
  end: Date;
  /** undefined keeps the current staff; null removes it. */
  staffId?: string | null;
  /** undefined keeps the current service; null removes it. */
  serviceId?: string | null;
  reason?: string | null;
  expectedUpdatedAt?: string;
  expectedScheduleVersion?: number;
  expectedBusinessTimezone?: string;
}

export async function rescheduleBookingInTx(tx: BusinessDb, input: RescheduleInput): Promise<BookingRow> {
  await lockBusiness(tx, input.businessId);
  const timezone = await businessTimezone(tx, input.businessId, input.expectedBusinessTimezone);
  const current = await getBooking(tx, input.businessId, input.bookingId);
  checkExpected(current, input);
  if (!isActiveStatus(current.status))
    throw new BusinessError('INVALID_STATE', 'Only scheduled or confirmed bookings can be changed.');
  const staffId = input.staffId === undefined ? current.staffId : input.staffId;
  if (input.serviceId && input.serviceId !== current.serviceId)
    await getBookableService(tx, input.businessId, input.serviceId);
  const moved =
    input.start.getTime() !== current.startsAt.getTime() ||
    input.end.getTime() !== current.endsAt.getTime() ||
    staffId !== current.staffId;
  if (moved) {
    await requireDispatchCleared(tx, current);
    await requireBookingSlot(tx, {
      businessId: input.businessId,
      staffId,
      start: input.start,
      end: input.end,
      excludeBookingId: current.id,
    });
  }
  return await tx.booking.update({
    where: { id: current.id },
    data: {
      startsAt: input.start,
      endsAt: input.end,
      staffId,
      ...(input.serviceId !== undefined ? { serviceId: input.serviceId } : {}),
      businessTimezone: timezone,
      ...(input.reason !== undefined ? { reason: input.reason?.trim() || null } : {}),
      ...(moved ? { scheduleVersion: { increment: 1 } } : {}),
    },
    include: bookingInclude,
  });
}

export interface StatusInput {
  businessId: string;
  bookingId: string;
  status: BookingStatus;
  cancellationReason?: string | null;
  expectedUpdatedAt?: string;
  expectedScheduleVersion?: number;
  /** Reject unless the booking currently holds capacity (checked after the lock). */
  requireActive?: boolean;
}

/**
 * The one status transition (D10 applyBookingStatus). Cancelling/no-show/complete release the slot;
 * moving back to SCHEDULED/CONFIRMED from a released state re-checks availability and bumps the version.
 */
export async function setBookingStatusInTx(tx: BusinessDb, input: StatusInput): Promise<BookingRow> {
  await lockBusiness(tx, input.businessId);
  const current = await getBooking(tx, input.businessId, input.bookingId);
  checkExpected(current, input);
  if (input.requireActive && !isActiveStatus(current.status))
    throw new BusinessError('INVALID_STATE', 'Only scheduled or confirmed bookings can be changed.');
  if (current.status !== input.status && !isActiveStatus(input.status))
    await requireDispatchCleared(tx, current);
  const rebooking = isActiveStatus(input.status) && !isActiveStatus(current.status);
  if (rebooking)
    await requireBookingSlot(tx, {
      businessId: input.businessId,
      staffId: current.staffId,
      start: current.startsAt,
      end: current.endsAt,
      excludeBookingId: current.id,
    });
  const cancelling = input.status === 'CANCELLED';
  return await tx.booking.update({
    where: { id: current.id },
    data: {
      status: input.status,
      cancelledAt: cancelling ? (current.cancelledAt ?? new Date()) : null,
      cancellationReason: cancelling ? input.cancellationReason?.trim() || null : null,
      ...(rebooking ? { scheduleVersion: { increment: 1 } } : {}),
    },
    include: bookingInclude,
  });
}

export async function cancelBookingInTx(
  tx: BusinessDb,
  input: Omit<StatusInput, 'status' | 'requireActive'>,
): Promise<BookingRow> {
  return await setBookingStatusInTx(tx, { ...input, status: 'CANCELLED', requireActive: true });
}
