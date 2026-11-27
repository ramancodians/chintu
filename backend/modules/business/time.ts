/**
 * Timezone helpers on Intl.DateTimeFormat (D10 uses luxon; Chintu has no luxon dependency).
 * A "local date" is `YYYY-MM-DD`; a "minute of day" is 0–1440 in business wall-clock time.
 */
import { BusinessError } from './errors';

export const DEFAULT_TIMEZONE = 'Asia/Kolkata';

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let value = formatters.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, value);
  }
  return value;
}

export function isValidTimezone(timezone: string): boolean {
  const candidate = timezone.trim();
  if (!candidate || candidate.toLowerCase() === 'local') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return true;
  } catch {
    return false;
  }
}

/** D10 `assertExplicitIanaTimezone`. */
export function assertExplicitIanaTimezone(timezone: string): string {
  if (!isValidTimezone(timezone))
    throw new BusinessError('INVALID_ARGUMENT', `An explicit IANA timezone is required (got "${timezone}").`);
  return timezone.trim();
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function zonedParts(date: Date, timezone: string): ZonedParts {
  const parts: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour! % 24,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** Minutes east of UTC at that instant. */
export function offsetMinutes(date: Date, timezone: string): number {
  const p = zonedParts(date, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

export function localDateOf(date: Date, timezone: string): string {
  const p = zonedParts(date, timezone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function isLocalDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addLocalDays(localDate: string, days: number): string {
  const date = new Date(`${localDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(fromLocalDate: string, toLocalDate: string): number {
  return Math.round(
    (Date.parse(`${toLocalDate}T12:00:00Z`) - Date.parse(`${fromLocalDate}T12:00:00Z`)) / 86_400_000,
  );
}

/** 1 = Monday … 7 = Sunday. */
export function isoWeekdayOf(localDate: string): number {
  const day = new Date(`${localDate}T12:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/**
 * UTC instant of a business wall-clock time. `strict` returns null for a nonexistent (spring-forward)
 * wall time, like D10's `localMinute`, which skips such windows rather than silently moving them.
 * Minute 1440 is midnight at the start of the next day.
 */
export function localToUtc(
  localDate: string,
  minuteOfDay: number,
  timezone: string,
  strict = true,
): Date | null {
  if (minuteOfDay >= 1440)
    return localToUtc(addLocalDays(localDate, 1), minuteOfDay - 1440, timezone, strict);
  const [year, month, day] = localDate.split('-').map(Number) as [number, number, number];
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = offsetMinutes(new Date(guess), timezone);
  let instant = guess - first * 60_000;
  const second = offsetMinutes(new Date(instant), timezone);
  if (second !== first) instant = guess - second * 60_000;
  const result = new Date(instant);
  const check = zonedParts(result, timezone);
  if (
    check.year !== year ||
    check.month !== month ||
    check.day !== day ||
    check.hour !== hour ||
    check.minute !== minute
  )
    return strict ? null : result;
  return result;
}

/** UTC instant of local midnight (or the first valid instant of that day). */
export function startOfLocalDay(localDate: string, timezone: string): Date {
  return localToUtc(localDate, 0, timezone, false)!;
}

/** Fractional minutes since local midnight. */
export function localMinuteOfDay(date: Date, timezone: string): number {
  const p = zonedParts(date, timezone);
  return p.hour * 60 + p.minute + p.second / 60 + (date.getUTCMilliseconds() % 1000) / 60_000;
}

function pad(value: number, width = 2) {
  return String(Math.abs(value)).padStart(width, '0');
}

export function formatOffset(minutes: number): string {
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
}

/** ISO 8601 with the zone's offset, e.g. `2026-11-20T10:00:00+05:30`. */
export function toOffsetIso(date: Date, timezone: string): string {
  const p = zonedParts(date, timezone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${formatOffset(
    offsetMinutes(date, timezone),
  )}`;
}

/** `2026-11-20 10:00 +05:30` (D10 label: "yyyy-LL-dd HH:mm ZZZZ"). */
export function formatLocal(date: Date, timezone: string): string {
  const p = zonedParts(date, timezone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} ${formatOffset(
    offsetMinutes(date, timezone),
  )}`;
}

/** D10 `formatBookingLocal`: `Fri, 20 Nov 2026 10:00–10:30 +05:30 (Asia/Kolkata)`. */
export function describeSlot(start: Date, end: Date, timezone: string): string {
  const day = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(start);
  const s = zonedParts(start, timezone);
  const e = zonedParts(end, timezone);
  return `${day} ${pad(s.hour)}:${pad(s.minute)}–${pad(e.hour)}:${pad(e.minute)} ${formatOffset(
    offsetMinutes(end, timezone),
  )} (${timezone})`;
}
