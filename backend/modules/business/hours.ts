/**
 * Business settings & weekly hours. Port of D10 modules/reception/business-hours.service.ts (writeBusinessHours)
 * plus the future-booking conflict check from D10 modules/mcp/domain-setup.ts (BUSINESS_HOURS).
 */
import { createHash } from 'node:crypto';
import { stableJson } from '../mcp/contracts';
import { scheduleAllows, specialWindows, validateWeeklyWindows, type WeeklyWindow } from './availability';
import { BusinessError, type BusinessDb } from './errors';
import { assertExplicitIanaTimezone, DEFAULT_TIMEZONE, isValidTimezone, localDateOf } from './time';

/** Statuses that hold business capacity (D10 `BOOKED`). */
export const ACTIVE_STATUSES = ['SCHEDULED', 'CONFIRMED'] as const;

/** The business's IANA timezone (falls back to Asia/Kolkata, D10's default). Used by the MCP core for principals. */
export async function resolveBusinessTimezone(db: BusinessDb, businessId: string): Promise<string> {
  const row = await db.businessSettings.findUnique({ where: { businessId }, select: { timezone: true } });
  return row && isValidTimezone(row.timezone) ? row.timezone : DEFAULT_TIMEZONE;
}

/**
 * Take the per-business write lock and bump `bookingVersion`. SQLite serialises writers, so making this the
 * first write of a transaction is the lite equivalent of D10's `SELECT ... FROM "Business" FOR UPDATE`.
 */
export async function lockBusiness(tx: BusinessDb, businessId: string) {
  return await tx.businessSettings.upsert({
    where: { businessId },
    create: { businessId, bookingVersion: 1 },
    update: { bookingVersion: { increment: 1 } },
  });
}

export interface BusinessHours {
  timezone: string;
  slot_duration_minutes: number;
  booking_lead_minutes: number;
  booking_horizon_days: number;
  weekly_windows: { iso_weekday: number; start_minute: number; end_minute: number }[];
  updated_at: string;
}

/** Configured hours, or null (D10: no BusinessAvailability row). */
export async function readBusinessHours(db: BusinessDb, businessId: string): Promise<BusinessHours | null> {
  const row = await db.businessSettings.findUnique({
    where: { businessId },
    include: { weeklyHours: { orderBy: [{ isoWeekday: 'asc' }, { startMinute: 'asc' }] } },
  });
  if (!row?.hoursConfiguredAt) return null;
  return {
    timezone: row.timezone,
    slot_duration_minutes: row.slotMinutes,
    booking_lead_minutes: row.bookingLeadMinutes,
    booking_horizon_days: row.bookingHorizonDays,
    weekly_windows: row.weeklyHours.map((w) => ({
      iso_weekday: w.isoWeekday,
      start_minute: w.startMinute,
      end_minute: w.endMinute,
    })),
    updated_at: row.hoursConfiguredAt.toISOString(),
  };
}

/** Stable digest used by prepared operations to detect concurrent hour changes. */
export function hoursRevision(hours: BusinessHours | null): string {
  return createHash('sha256').update(stableJson(hours)).digest('hex');
}

export interface BusinessHoursInput {
  timezone: string;
  slotDurationMinutes: number;
  bookingLeadMinutes: number;
  bookingHorizonDays: number;
  /** Empty closes all booking availability. */
  days: WeeklyWindow[];
}

export function validateBusinessHoursInput(input: BusinessHoursInput): BusinessHoursInput {
  const timezone = assertExplicitIanaTimezone(input.timezone);
  const days = input.days.length ? validateWeeklyWindows(input.days) : [];
  return { ...input, timezone, days };
}

/**
 * Replace business hours. Caller runs inside a transaction; this takes the business lock first and rejects
 * hours that would strand future active bookings (D10 domain-setup BUSINESS_HOURS).
 */
export async function writeBusinessHours(
  tx: BusinessDb,
  businessId: string,
  actor: string,
  raw: BusinessHoursInput,
) {
  const input = validateBusinessHoursInput(raw);
  const previous = await lockBusiness(tx, businessId);
  const today = localDateOf(new Date(), input.timezone);
  const specialHours = await tx.businessSpecialHours.findMany({
    where: { businessId, localDate: { gte: today } },
    select: { localDate: true, windows: true },
  });
  if (specialHours.length && previous.timezone !== input.timezone)
    throw new BusinessError(
      'SCHEDULE_CONFLICT',
      'Remove or review future special hours before changing the timezone.',
    );
  const specialByDate = new Map(
    specialHours.map((entry) => [entry.localDate, specialWindows(entry.localDate, entry.windows)]),
  );
  const booked = await tx.booking.findMany({
    where: { businessId, status: { in: [...ACTIVE_STATUSES] }, endsAt: { gt: new Date() } },
    select: { startsAt: true, endsAt: true, staff: { select: { bufferMinutes: true } } },
  });
  if (
    booked.some(
      (row) =>
        !scheduleAllows(
          {
            windows: specialByDate.get(localDateOf(row.startsAt, input.timezone)) ?? input.days,
            leave: [],
            bufferMinutes: row.staff?.bufferMinutes ?? 0,
          },
          input.timezone,
          row.startsAt,
          row.endsAt,
        ),
    )
  )
    throw new BusinessError(
      'SCHEDULE_CONFLICT',
      'These hours conflict with future bookings. Move those bookings first.',
    );
  const now = new Date();
  await tx.businessSettings.update({
    where: { businessId },
    data: {
      timezone: input.timezone,
      slotMinutes: input.slotDurationMinutes,
      bookingLeadMinutes: input.bookingLeadMinutes,
      bookingHorizonDays: input.bookingHorizonDays,
      hoursConfiguredAt: now,
      updatedBy: actor,
    },
  });
  await tx.businessWeeklyHours.deleteMany({ where: { businessId } });
  if (input.days.length)
    await tx.businessWeeklyHours.createMany({ data: input.days.map((day) => ({ ...day, businessId })) });
  return (await readBusinessHours(tx, businessId))!;
}
