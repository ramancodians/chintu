/**
 * Schedule parsing for the Organiser, ported from the Hermes agent's `cron/jobs.py` (parse_duration,
 * parse_schedule, compute_next_run). Accepted forms (natural language is turned into one of these by the agent):
 *   "30m" / "2h" / "1d" / "in 30m"   → once, that long from now
 *   "every 30m" / "every 2h"         → interval (recurring)
 *   "0 9 * * 1"                      → cron (5 fields), read in the job's timezone
 *   "2026-12-01T17:00"               → once at that wall-clock time in the job's timezone (or an explicit offset)
 */
import { CronExpressionParser } from 'cron-parser';
import { formatIndiaDateTime } from '../../../shared/india-time';

export type ScheduleKind = 'ONCE' | 'INTERVAL' | 'CRON';

export interface ParsedSchedule {
  kind: ScheduleKind;
  /** ISO instant (ONCE), minutes (INTERVAL) or cron expression (CRON). */
  expr: string;
  display: string;
}

export class ScheduleError extends Error {}

/** Same as Hermes: one-shots created a little after their minute still fire. */
const ONESHOT_GRACE_MS = 120_000;
const MIN_INTERVAL_MINUTES = 5;

export function parseDuration(input: string): number {
  const match = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/.exec(input.trim().toLowerCase());
  if (!match) throw new ScheduleError(`Invalid duration "${input}". Use a format like "30m", "2h" or "1d".`);
  const minutes = Number(match[1]) * { m: 1, h: 60, d: 1440 }[match[2]![0] as 'm' | 'h' | 'd'];
  if (minutes < 1) throw new ScheduleError('Duration must be at least 1 minute.');
  return minutes;
}

export function assertTimezone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new ScheduleError(`Unknown timezone "${tz}". Use an IANA name such as "Asia/Kolkata".`);
  }
}

/** Offset (ms) of `tz` from UTC at the given instant. */
function tzOffsetMs(instant: number, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** Wall-clock fields in `tz` → UTC Date (Hermes anchors naive timestamps to the configured zone the same way). */
function zonedToUtc(fields: number[], tz: string): Date {
  const [y, mo, d, h = 0, mi = 0, s = 0] = fields;
  const guess = Date.UTC(y!, mo! - 1, d!, h, mi, s);
  let utc = guess - tzOffsetMs(guess, tz);
  utc = guess - tzOffsetMs(utc, tz);
  return new Date(utc);
}

export function formatInTz(date: Date | null | undefined, tz: string): string | null {
  if (!date) return null;
  return formatIndiaDateTime(date, { timeZone: tz, showZone: false });
}

export function parseSchedule(input: string, timezone: string, now = new Date()): ParsedSchedule {
  const schedule = input.trim();
  const lower = schedule.toLowerCase();
  if (!schedule) throw new ScheduleError('Schedule is required.');

  if (lower.startsWith('every ')) {
    const minutes = parseDuration(schedule.slice(6));
    if (minutes < MIN_INTERVAL_MINUTES)
      throw new ScheduleError(`Recurring jobs can run at most every ${MIN_INTERVAL_MINUTES} minutes.`);
    return { kind: 'INTERVAL', expr: String(minutes), display: `every ${minutes}m` };
  }

  const parts = schedule.split(/\s+/);
  if (parts.length === 5 && parts.every((p) => /^[\d*\-,/A-Za-z?LW#]+$/.test(p)) && /[\d*]/.test(parts[0]!)) {
    try {
      CronExpressionParser.parse(schedule, { tz: timezone, currentDate: now }).next();
    } catch (error) {
      throw new ScheduleError(`Invalid cron expression "${schedule}": ${(error as Error).message}`);
    }
    return { kind: 'CRON', expr: schedule, display: schedule };
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(schedule)) {
    const naive = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(schedule);
    const at = naive
      ? zonedToUtc(naive.slice(1).filter(Boolean).map(Number), timezone)
      : new Date(schedule.replace(/Z$/, '+00:00'));
    if (Number.isNaN(at.getTime())) throw new ScheduleError(`Invalid timestamp "${schedule}".`);
    if (at.getTime() < now.getTime() - ONESHOT_GRACE_MS) throw new ScheduleError('That time is in the past.');
    return { kind: 'ONCE', expr: at.toISOString(), display: `once at ${formatInTz(at, timezone)}` };
  }

  try {
    const minutes = parseDuration(lower.startsWith('in ') ? schedule.slice(3) : schedule);
    const at = new Date(now.getTime() + minutes * 60_000);
    return { kind: 'ONCE', expr: at.toISOString(), display: `once in ${schedule.replace(/^in\s+/i, '')}` };
  } catch {
    // fall through
  }

  throw new ScheduleError(
    `Invalid schedule "${schedule}". Use "30m" (once, from now), "every 2h" (recurring), ` +
      `"0 9 * * 1" (cron, in the business timezone) or "2026-12-01T17:00" (once at a local time).`,
  );
}

/** Next fire after `after` (Hermes compute_next_run). Null = no more runs. */
export function computeNextRun(
  kind: ScheduleKind,
  expr: string,
  timezone: string,
  opts: { after?: Date; lastRunAt?: Date | null } = {},
): Date | null {
  const after = opts.after ?? new Date();
  if (kind === 'ONCE') {
    if (opts.lastRunAt) return null;
    const at = new Date(expr);
    return at.getTime() >= after.getTime() - ONESHOT_GRACE_MS ? at : null;
  }
  if (kind === 'INTERVAL') return new Date(after.getTime() + Number(expr) * 60_000);
  return CronExpressionParser.parse(expr, { tz: timezone, currentDate: after }).next().toDate();
}
