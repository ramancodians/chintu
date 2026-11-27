/**
 * Pure availability engine. Port of D10 modules/bookings/availability.ts (computeAvailableSlots,
 * validateWeeklyWindows), day-availability.ts (computeDayAvailability) and staff-booking.ts
 * (scheduleAllows, intersection) onto Intl-based helpers.
 */
import { BusinessError } from './errors';
import {
  addLocalDays,
  assertExplicitIanaTimezone,
  daysBetween,
  formatLocal,
  isLocalDate,
  isoWeekdayOf,
  localDateOf,
  localMinuteOfDay,
  localToUtc,
  startOfLocalDay,
  toOffsetIso,
} from './time';

export interface WeeklyWindow {
  isoWeekday: number;
  startMinute: number;
  endMinute: number;
}

export interface Interval {
  startAtUtc: Date;
  endAtUtc: Date;
}

export interface StaffSchedule {
  windows: WeeklyWindow[];
  leave: Interval[];
  bufferMinutes: number;
}

export interface BookingSlot {
  startAtUtc: Date;
  endAtUtc: Date;
  businessLocal: string;
  requesterLocal: string;
  requesterLocalIso: string;
  businessTimezone: string;
  requesterTimezone: string;
}

export function validateWeeklyWindows(windows: WeeklyWindow[]): WeeklyWindow[] {
  if (!windows.length)
    throw new BusinessError('INVALID_ARGUMENT', 'At least one weekly availability window is required.');
  const sorted = windows
    .map((window) => {
      if (!Number.isInteger(window.isoWeekday) || window.isoWeekday < 1 || window.isoWeekday > 7)
        throw new BusinessError(
          'INVALID_ARGUMENT',
          'iso_weekday must be an integer from 1 (Monday) through 7 (Sunday).',
        );
      if (
        !Number.isInteger(window.startMinute) ||
        !Number.isInteger(window.endMinute) ||
        window.startMinute < 0 ||
        window.endMinute > 1440 ||
        window.startMinute >= window.endMinute
      )
        throw new BusinessError(
          'INVALID_ARGUMENT',
          'Availability minutes must satisfy 0 <= start < end <= 1440.',
        );
      return { isoWeekday: window.isoWeekday, startMinute: window.startMinute, endMinute: window.endMinute };
    })
    .sort((a, b) => a.isoWeekday - b.isoWeekday || a.startMinute - b.startMinute);
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]!;
    const current = sorted[index]!;
    if (previous.isoWeekday === current.isoWeekday && current.startMinute < previous.endMinute)
      throw new BusinessError(
        'INVALID_ARGUMENT',
        `Weekly availability windows overlap on ISO weekday ${current.isoWeekday}.`,
      );
  }
  return sorted;
}

/** Business windows ∩ staff shifts (D10 staff-booking `intersection`). */
export function intersectWindows(business: WeeklyWindow[], staff: WeeklyWindow[]): WeeklyWindow[] {
  return business.flatMap((left) =>
    staff
      .filter((right) => right.isoWeekday === left.isoWeekday)
      .flatMap((right) => {
        const startMinute = Math.max(left.startMinute, right.startMinute);
        const endMinute = Math.min(left.endMinute, right.endMinute);
        return startMinute < endMinute ? [{ isoWeekday: left.isoWeekday, startMinute, endMinute }] : [];
      }),
  );
}

export function specialWindows(date: string, value: unknown): WeeklyWindow[] {
  if (!Array.isArray(value)) throw new BusinessError('INVALID_STATE', 'The saved special hours are invalid.');
  const windows: WeeklyWindow[] = value.map((window: unknown) => {
    if (
      typeof window !== 'object' ||
      window === null ||
      !('start_minute' in window) ||
      typeof window.start_minute !== 'number' ||
      !('end_minute' in window) ||
      typeof window.end_minute !== 'number'
    )
      throw new BusinessError('INVALID_STATE', 'The saved special hours are invalid.');
    return { isoWeekday: isoWeekdayOf(date), startMinute: window.start_minute, endMinute: window.end_minute };
  });
  return windows.length ? validateWeeklyWindows(windows) : [];
}

/** Does [start, end + buffer) fit one weekly window on a single local day and avoid leave? (D10 scheduleAllows) */
export function scheduleAllows(schedule: StaffSchedule, timezone: string, start: Date, end: Date): boolean {
  const bufferedEnd = new Date(end.getTime() + schedule.bufferMinutes * 60_000);
  const startDate = localDateOf(start, timezone);
  const endDate = localDateOf(bufferedEnd, timezone);
  const nextMidnight =
    bufferedEnd.getTime() === startOfLocalDay(addLocalDays(startDate, 1), timezone).getTime();
  const startMinute = localMinuteOfDay(start, timezone);
  const endMinute = nextMidnight ? 1440 : localMinuteOfDay(bufferedEnd, timezone);
  const weekday = isoWeekdayOf(startDate);
  return (
    (startDate === endDate || nextMidnight) &&
    schedule.windows.some(
      (window) =>
        window.isoWeekday === weekday && startMinute >= window.startMinute && endMinute <= window.endMinute,
    ) &&
    !schedule.leave.some(
      (leave) =>
        start.getTime() < leave.endAtUtc.getTime() && bufferedEnd.getTime() > leave.startAtUtc.getTime(),
    )
  );
}

function overlaps(start: Date, end: Date, occupied: Interval) {
  return start.getTime() < occupied.endAtUtc.getTime() && end.getTime() > occupied.startAtUtc.getTime();
}

export interface SlotEngineInput {
  businessTimezone: string;
  requesterTimezone: string;
  fromLocalDate: string;
  toLocalDate: string;
  durationMinutes: number;
  slotIntervalMinutes: number;
  bookingLeadMinutes: number;
  bookingHorizonDays: number;
  windows: WeeklyWindow[];
  windowOverrides?: ReadonlyMap<string, WeeklyWindow[]>;
  occupied: Interval[];
  now: Date;
  limit?: number;
}

export function computeAvailableSlots(input: SlotEngineInput): BookingSlot[] {
  const businessTimezone = assertExplicitIanaTimezone(input.businessTimezone);
  const requesterTimezone = assertExplicitIanaTimezone(input.requesterTimezone);
  if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 5 || input.durationMinutes > 480)
    throw new BusinessError('INVALID_ARGUMENT', 'Booking duration must be between 5 and 480 minutes.');
  if (
    !Number.isInteger(input.slotIntervalMinutes) ||
    input.slotIntervalMinutes < 5 ||
    input.slotIntervalMinutes > 480
  )
    throw new BusinessError('INVALID_ARGUMENT', 'Slot interval must be between 5 and 480 minutes.');
  const windows = input.windows.length ? validateWeeklyWindows(input.windows) : [];
  if (!isLocalDate(input.fromLocalDate) || !isLocalDate(input.toLocalDate))
    throw new BusinessError('INVALID_ARGUMENT', 'Dates must use YYYY-MM-DD.');
  const requestedStart = startOfLocalDay(input.fromLocalDate, requesterTimezone);
  const requestedEnd = startOfLocalDay(addLocalDays(input.toLocalDate, 1), requesterTimezone);
  if (requestedEnd <= requestedStart)
    throw new BusinessError('INVALID_ARGUMENT', 'to_local_date must be on or after from_local_date.');
  if (daysBetween(input.fromLocalDate, input.toLocalDate) > 31)
    throw new BusinessError('INVALID_ARGUMENT', 'Slot searches are limited to 31 days.');

  const earliest = input.now.getTime() + input.bookingLeadMinutes * 60_000;
  const latest = input.now.getTime() + input.bookingHorizonDays * 86_400_000;
  const rangeStart = Math.max(requestedStart.getTime(), earliest);
  const rangeEnd = Math.min(requestedEnd.getTime(), latest);
  if (rangeEnd <= rangeStart) return [];

  const results: BookingSlot[] = [];
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 5000);
  const lastDate = localDateOf(new Date(rangeEnd), businessTimezone);
  for (
    let businessDate = localDateOf(new Date(rangeStart), businessTimezone);
    businessDate <= lastDate && results.length < limit;
    businessDate = addLocalDays(businessDate, 1)
  ) {
    const weekday = isoWeekdayOf(businessDate);
    const effective = input.windowOverrides?.get(businessDate) ?? windows;
    for (const window of effective.filter((item) => item.isoWeekday === weekday)) {
      const windowEnd = localToUtc(businessDate, window.endMinute, businessTimezone);
      if (!windowEnd) continue;
      for (
        let minute = window.startMinute;
        minute < window.endMinute && results.length < limit;
        minute += input.slotIntervalMinutes
      ) {
        const start = localToUtc(businessDate, minute, businessTimezone);
        if (!start) continue;
        const end = new Date(start.getTime() + input.durationMinutes * 60_000);
        if (end > windowEnd || start.getTime() < rangeStart || end.getTime() > rangeEnd) continue;
        if (input.occupied.some((item) => overlaps(start, end, item))) continue;
        results.push({
          startAtUtc: start,
          endAtUtc: end,
          businessLocal: formatLocal(start, businessTimezone),
          requesterLocal: formatLocal(start, requesterTimezone),
          requesterLocalIso: toOffsetIso(start, requesterTimezone),
          businessTimezone,
          requesterTimezone,
        });
      }
    }
  }
  return results;
}

export interface DayAvailability {
  /** Requester-local date. */
  date: string;
  capacity: number;
  booked: number;
  available: BookingSlot[];
}

/** Per-day load for a calendar picker (D10 computeDayAvailability). */
export function computeDayAvailability(input: SlotEngineInput): DayAvailability[] {
  const shared = { ...input, limit: 5000 };
  const capacity = computeAvailableSlots({ ...shared, bookingLeadMinutes: 0, occupied: [] });
  const open = computeAvailableSlots(shared);
  const bucket = (slots: BookingSlot[]) => {
    const byDate = new Map<string, BookingSlot[]>();
    for (const slot of slots) {
      const key = localDateOf(slot.startAtUtc, slot.requesterTimezone);
      byDate.set(key, [...(byDate.get(key) ?? []), slot]);
    }
    return byDate;
  };
  const capacityByDate = bucket(capacity);
  const openByDate = bucket(open);
  const days: DayAvailability[] = [];
  for (let date = input.fromLocalDate; date <= input.toLocalDate; date = addLocalDays(date, 1)) {
    const total = capacityByDate.get(date)?.length ?? 0;
    const available = openByDate.get(date) ?? [];
    days.push({ date, capacity: total, booked: Math.max(0, total - available.length), available });
  }
  return days;
}
