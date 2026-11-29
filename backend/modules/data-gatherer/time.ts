/**
 * Asia/Kolkata calling-window math. India has no DST, so IST is a fixed +05:30 offset; that keeps every guardrail
 * check exact and dependency-free. All inputs/outputs are UTC Date instants.
 */
import { GATHERER_CONFIG } from './config';

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

/** Minutes after IST midnight for an instant. */
export function istMinuteOfDay(at: Date): number {
  const local = new Date(at.getTime() + IST_OFFSET_MS);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
}

/** UTC instant of 00:00 IST on the IST day containing `at`. */
export function istDayStart(at: Date): Date {
  const local = at.getTime() + IST_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - IST_OFFSET_MS);
}

export const sameIstDay = (a: Date, b: Date) => istDayStart(a).getTime() === istDayStart(b).getTime();

/** True when `at` is inside the 10:00–19:00 IST window. */
export function insideCallingWindow(at: Date): boolean {
  const minute = istMinuteOfDay(at);
  return minute >= GATHERER_CONFIG.windowStartMinute && minute < GATHERER_CONFIG.windowEndMinute;
}

/** The first instant >= `at` that is inside the window. */
export function nextWindowOpening(at: Date): Date {
  if (insideCallingWindow(at)) return at;
  const dayStart = istDayStart(at);
  const todayOpen = new Date(dayStart.getTime() + GATHERER_CONFIG.windowStartMinute * 60_000);
  return at < todayOpen ? todayOpen : new Date(todayOpen.getTime() + DAY_MS);
}

/** 10:00 IST on the next IST day. */
export function nextDayOpening(at: Date): Date {
  return new Date(istDayStart(at).getTime() + DAY_MS + GATHERER_CONFIG.windowStartMinute * 60_000);
}

export function formatIst(at: Date | null | undefined): string | null {
  if (!at) return null;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: GATHERER_CONFIG.timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(at);
}

export interface CallHistory {
  /** Call attempts already made, any outcome. */
  callAttempts: Date[];
  /** Day the owner last said stop (no outreach on that IST day). */
  lastStopAt: Date | null;
}

/**
 * Earliest allowed call time at or after `now`: inside 10:00–19:00 IST, at least 2h after the last attempt, fewer than
 * 3 attempts on that IST day, and never on a day the owner said stop. Pure: callers re-check at fire time.
 */
export function nextCallSlot(now: Date, history: CallHistory): Date {
  const last = history.callAttempts.reduce<Date | null>((a, b) => (!a || b > a ? b : a), null);
  let candidate = now;
  if (last) {
    const spaced = new Date(last.getTime() + GATHERER_CONFIG.minCallSpacingMinutes * 60_000);
    if (spaced > candidate) candidate = spaced;
  }
  for (let i = 0; i < 14; i++) {
    candidate = nextWindowOpening(candidate);
    if (history.lastStopAt && sameIstDay(candidate, history.lastStopAt)) {
      candidate = nextDayOpening(candidate);
      continue;
    }
    const sameDay = history.callAttempts.filter((t) => sameIstDay(t, candidate)).length;
    if (sameDay >= GATHERER_CONFIG.maxCallsPerDay) {
      candidate = nextDayOpening(candidate);
      continue;
    }
    return candidate;
  }
  return candidate;
}
