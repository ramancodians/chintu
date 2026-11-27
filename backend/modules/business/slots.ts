/**
 * Booking availability shared by the slot picker and the final in-transaction check.
 * Port of D10 modules/bookings/staff-booking.ts (bookingDays, requireBookingSlot):
 * business hours ∩ staff shifts, minus staff leave, minus every active booking in the business
 * (business capacity stays one — D10's business-wide booking exclusion), with the staff's buffer appended.
 */
import {
  computeDayAvailability,
  intersectWindows,
  specialWindows,
  type Interval,
  type WeeklyWindow,
} from './availability';
import { BusinessError, type BusinessDb } from './errors';
import { ACTIVE_STATUSES } from './hours';
import {
  addLocalDays,
  assertExplicitIanaTimezone,
  daysBetween,
  DEFAULT_TIMEZONE,
  isLocalDate,
  localDateOf,
  startOfLocalDay,
} from './time';

export interface BookingDaysInput {
  businessId: string;
  staffId?: string | null;
  /** Local dates in `timezone` (defaults to the business timezone). */
  from: string;
  to: string;
  timezone?: string;
  durationMinutes?: number;
  excludeBookingId?: string;
  now?: Date;
}

export interface SlotView {
  startAtUtc: string;
  endAtUtc: string;
  /** Requester-local ISO with offset. */
  startAtLocal: string;
  label: string;
}

export interface BookingDaysResult {
  timezone: string;
  businessTimezone: string;
  slotDurationMinutes: number;
  configured: boolean;
  days: { date: string; capacity: number; booked: number; available: SlotView[] }[];
}

export async function bookingDays(db: BusinessDb, input: BookingDaysInput): Promise<BookingDaysResult> {
  if (
    !isLocalDate(input.from) ||
    !isLocalDate(input.to) ||
    input.to < input.from ||
    daysBetween(input.from, input.to) >= 31
  )
    throw new BusinessError('INVALID_ARGUMENT', 'Choose a valid range of up to 31 days.');
  const settings = await db.businessSettings.findUnique({
    where: { businessId: input.businessId },
    include: { weeklyHours: true },
  });
  if (!settings?.hoursConfiguredAt) {
    const timezone = settings?.timezone ?? DEFAULT_TIMEZONE;
    return { timezone, businessTimezone: timezone, slotDurationMinutes: 30, configured: false, days: [] };
  }
  const timezone = assertExplicitIanaTimezone(input.timezone || settings.timezone);
  let windows: WeeklyWindow[] = settings.weeklyHours.map(({ isoWeekday, startMinute, endMinute }) => ({
    isoWeekday,
    startMinute,
    endMinute,
  }));
  let buffer = 0;
  let staffWindows: WeeklyWindow[] | undefined;
  const leave: Interval[] = [];
  if (input.staffId) {
    const staff = await db.staff.findFirst({
      where: { id: input.staffId, businessId: input.businessId },
      include: { weeklySchedule: true, leave: true },
    });
    if (!staff?.active)
      throw new BusinessError('NOT_FOUND', 'Choose an active staff member of this business.');
    buffer = staff.bufferMinutes;
    if (staff.hasCustomSchedule) {
      staffWindows = staff.weeklySchedule;
      windows = intersectWindows(windows, staffWindows);
    }
    for (const row of staff.leave) leave.push({ startAtUtc: row.startsAt, endAtUtc: row.endsAt });
  }
  const rangeStart = startOfLocalDay(input.from, timezone);
  const rangeEnd = startOfLocalDay(addLocalDays(input.to, 1), timezone);
  const [occupiedRows, specialHours, fieldJobs] = await Promise.all([
    db.booking.findMany({
      where: {
        businessId: input.businessId,
        status: { in: [...ACTIVE_STATUSES] },
        ...(input.excludeBookingId ? { id: { not: input.excludeBookingId } } : {}),
        startsAt: { lt: rangeEnd },
        endsAt: { gt: new Date(rangeStart.getTime() - 120 * 60_000) },
      },
      select: { startsAt: true, endsAt: true, staffId: true },
    }),
    db.businessSpecialHours.findMany({
      where: {
        businessId: input.businessId,
        localDate: {
          gte: localDateOf(rangeStart, settings.timezone),
          lte: localDateOf(rangeEnd, settings.timezone),
        },
      },
      select: { localDate: true, windows: true },
    }),
    input.staffId
      ? db.ownerFieldJob.findMany({
          where: {
            businessId: input.businessId,
            staffId: input.staffId,
            status: { in: ['ASSIGNED', 'EN_ROUTE', 'ON_SITE'] },
            startsAt: { lt: rangeEnd },
            endsAt: { gt: new Date(rangeStart.getTime() - buffer * 60_000) },
            ...(input.excludeBookingId
              ? { OR: [{ bookingId: null }, { bookingId: { not: input.excludeBookingId } }] }
              : {}),
          },
          select: { startsAt: true, endsAt: true },
        })
      : [],
  ]);
  const windowOverrides = new Map(
    specialHours.map((day) => {
      const effective = specialWindows(day.localDate, day.windows);
      return [day.localDate, staffWindows ? intersectWindows(effective, staffWindows) : effective] as const;
    }),
  );
  const occupied = occupiedRows.map((row) => ({
    startAtUtc: row.startsAt,
    endAtUtc: new Date(
      row.endsAt.getTime() + (input.staffId && row.staffId === input.staffId ? buffer : 0) * 60_000,
    ),
  }));
  const duration = input.durationMinutes ?? settings.slotMinutes;
  if (duration + buffer > 480)
    throw new BusinessError(
      'INVALID_ARGUMENT',
      'Booking duration plus staff buffer cannot exceed eight hours.',
    );
  const days =
    !windows.length && !windowOverrides.size
      ? []
      : computeDayAvailability({
          businessTimezone: settings.timezone,
          requesterTimezone: timezone,
          fromLocalDate: input.from,
          toLocalDate: input.to,
          durationMinutes: duration + buffer,
          slotIntervalMinutes: settings.slotMinutes,
          bookingLeadMinutes: settings.bookingLeadMinutes,
          bookingHorizonDays: settings.bookingHorizonDays,
          windows,
          windowOverrides,
          occupied: [
            ...occupied,
            ...leave,
            ...fieldJobs.map((job) => ({
              startAtUtc: job.startsAt,
              endAtUtc: new Date(job.endsAt.getTime() + buffer * 60_000),
            })),
          ],
          now: input.now ?? new Date(),
        }).map((day) => ({
          date: day.date,
          capacity: day.capacity,
          booked: day.booked,
          available: day.available.map((slot) => ({
            startAtUtc: slot.startAtUtc.toISOString(),
            endAtUtc: new Date(slot.endAtUtc.getTime() - buffer * 60_000).toISOString(),
            startAtLocal: slot.requesterLocalIso,
            label: slot.requesterLocal,
          })),
        }));
  return {
    timezone,
    businessTimezone: settings.timezone,
    slotDurationMinutes: settings.slotMinutes,
    configured: true,
    days,
  };
}

/** Final availability check; call inside the transaction after `lockBusiness`. */
export async function requireBookingSlot(
  db: BusinessDb,
  input: {
    businessId: string;
    staffId?: string | null;
    start: Date;
    end: Date;
    excludeBookingId?: string;
  },
) {
  const settings = await db.businessSettings.findUnique({
    where: { businessId: input.businessId },
    select: { timezone: true, hoursConfiguredAt: true },
  });
  if (!settings?.hoursConfiguredAt)
    throw new BusinessError('INVALID_STATE', 'Configure business hours before scheduling bookings.');
  const duration = (input.end.getTime() - input.start.getTime()) / 60_000;
  if (!Number.isInteger(duration) || duration < 5 || duration > 480)
    throw new BusinessError('INVALID_ARGUMENT', 'Booking duration must be between 5 and 480 minutes.');
  const date = localDateOf(input.start, settings.timezone);
  const result = await bookingDays(db, {
    businessId: input.businessId,
    staffId: input.staffId,
    from: date,
    to: date,
    durationMinutes: duration,
    excludeBookingId: input.excludeBookingId,
  });
  const found = result.days.some((day) =>
    day.available.some(
      (slot) =>
        Date.parse(slot.startAtUtc) === input.start.getTime() &&
        Date.parse(slot.endAtUtc) === input.end.getTime(),
    ),
  );
  if (!found)
    throw new BusinessError(
      'SLOT_UNAVAILABLE',
      'This time is no longer available. Refresh slots and choose again.',
    );
}
