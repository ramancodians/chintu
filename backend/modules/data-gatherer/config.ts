/**
 * Data Gatherer hard limits and the global kill switch. Hardcoded on purpose (Raman: no env-var sprawl). Changing any
 * of these is a reviewed code change. Every value here is enforced in code (service.ts / time.ts), not only in prompts.
 */
import type { AppEnv } from '../../config/app-env';

export const GATHERER_CONFIG = {
  /**
   * GLOBAL KILL SWITCH per deployment environment. false = no calls, no WhatsApp, no new schedules, and every queued
   * outreach is skipped when it fires. Production stays OFF until Raman flips it in a reviewed change.
   */
  enabledIn: { development: true, staging: false, production: false } satisfies Record<AppEnv, boolean>,
  /** Asia/Kolkata calling window [start, end) in minutes after local midnight: 10:00–19:00. */
  timezone: 'Asia/Kolkata',
  windowStartMinute: 10 * 60,
  windowEndMinute: 19 * 60,
  /** Hard caps (per Asia/Kolkata day). Raman said "3-4 calls a day"; 3 is the hard cap. */
  maxCallsPerDay: 3,
  maxWhatsAppPerDay: 2,
  /** Minimum gap between two call attempts. */
  minCallSpacingMinutes: 120,
  /** WhatsApp follow-up sent this long after a call attempt (still inside the window and under the cap). */
  whatsAppFollowUpDelayMinutes: 15,
  /**
   * A call targets at most this many items, and the AI conversation has at most this many owner turns. Raised
   * 2026-11-30 (3 -> 5 items, 8 -> 14 turns) so one answered call gathers more; the daily call cap is unchanged.
   */
  itemsPerCall: 5,
  maxTurnsPerCall: 14,
  /** A WhatsApp follow-up lists at most this many items. */
  itemsPerWhatsApp: 3,
  maxSilencesPerCall: 2,
  /** Auto-enrol onboarded businesses created in the last N days whose owner has a verified phone. */
  autoEnrollWindowDays: 30,
  /** How often the sweep runs (enrol + re-plan). */
  sweepEveryMinutes: 30,
  /** BullMQ queue, separate from the Organiser's so it never counts toward the owner's 5 Organiser jobs. */
  queueName: 'data-gatherer',
} as const;

/** WhatsApp replies that opt the owner out (matched against the whole trimmed message). */
export const STOP_PATTERNS: readonly RegExp[] = [
  /^\s*stop\s*[.!]*\s*$/i,
  /^\s*रुको\s*[.!।]*\s*$/u,
  /^\s*ruko\s*[.!]*\s*$/i,
  /^\s*band\s*karo\s*[.!]*\s*$/i,
  /^\s*बंद\s*करो\s*[.!।]*\s*$/u,
  /^\s*unsubscribe\s*$/i,
];

export const isStopMessage = (body: string) => STOP_PATTERNS.some((pattern) => pattern.test(body.trim()));

/** The DTMF key that permanently opts the owner out of Data Gatherer calls. */
export const OPT_OUT_DIGIT = '9';
