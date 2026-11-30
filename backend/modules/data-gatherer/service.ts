/**
 * Data Gatherer service: state, guardrails, planning, outreach execution, opt-out/pause/resume, accountability
 * (challenge/explain), persona generation, and the call conversation turns.
 *
 * Guardrails are enforced HERE, in code, at both plan time and fire time (a queued job can never bypass them):
 *   - kill switch (config.ts, per environment) + per-business pause/opt-out/done  → guard, planNext
 *   - owner-only: destination is always the owner's verified User.phone           → ownerContact
 *   - 10:00–19:00 IST, ≥2h spacing, ≤3 calls/day, ≤2 WhatsApp/day, no stop-day      → guard + time.ts nextCallSlot
 *   - press 9 / WhatsApp STOP → permanent opt-out + cancel every scheduled job      → optOut, callTurn, handleOwnerStop
 *   - checklist complete → DONE, all outreach cancelled                            → planNext / fireAction / markDone
 *   - never store credentials/OTPs/card numbers from a call                        → saveAnswers
 */
import { createHash } from 'node:crypto';
import type {
  GathererAction,
  GathererActionType,
  GathererState,
  Prisma,
  PrismaClient,
} from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import { getAppEnv } from '../../config/app-env';
import { storeGathererAudio } from './audio';
import {
  CHECKLIST_ITEMS,
  computeChecklist,
  ITEM_DEFINITIONS,
  pickTargets,
  readAnswers,
  type Checklist,
  type ChecklistItem,
  type ChecklistItemId,
} from './checklist';
import { GATHERER_CONFIG, OPT_OUT_DIGIT } from './config';
import { askGatherer, parseJsonObject } from './llm';
import {
  buildCallTurnPrompt,
  buildChallengePrompt,
  buildPersonaPrompt,
  buildReasonPrompt,
  OPT_OUT_GOODBYE,
  OPT_OUT_NOTICE,
} from './prompt';
import { dequeueAction, enqueueAction, startGathererScheduler, stopGathererScheduler } from './scheduler';
import { formatIst, insideCallingWindow, istDayStart, nextCallSlot, sameIstDay } from './time';

type Db = PrismaClient | Prisma.TransactionClient;

export const PERSONA_NOTE_PATH = 'persona.md';

export class GathererError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT' | 'UNAVAILABLE' | 'INVALID_ARGUMENT',
    message: string,
  ) {
    super(message);
  }
  get status() {
    return { NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, UNAVAILABLE: 503, INVALID_ARGUMENT: 400 }[
      this.code
    ];
  }
}

export interface GathererDeps {
  prisma: PrismaClient;
  /** Public API origin Plivo calls back (turn + audio URLs). */
  publicBaseUrl: string;
  /** Knowledge-base vault I/O (persona.md). */
  knowledge: {
    read(businessId: string, notePath: string): Promise<string | null>;
    write(businessId: string, notePath: string, content: string): Promise<void>;
  };
  /** Dial through the existing calling service/provider. `playbackUrl` is the opening line's audio (or null). */
  startCall(input: {
    businessId: string;
    to: string;
    playbackUrl: string | null;
    idempotencyKey: string;
  }): Promise<{ id: string; status: string; provider: string }>;
  /** Send a follow-up to the owner through the messages module. */
  sendOwnerMessage(input: {
    businessId: string;
    ownerUserId: string;
    to: string;
    body: string;
  }): Promise<{ messageId: string; channel: string; status: string }>;
  /** Text → WAV (Gemini TTS through audio-maker, male voice). Throws when speech is not configured. */
  synthesize(text: string): Promise<Buffer>;
}

let deps: GathererDeps | null = null;
export const getGathererPrisma = () => deps?.prisma ?? null;
function rt(): GathererDeps {
  if (!deps) throw new GathererError('UNAVAILABLE', 'The Data Gatherer is not running.');
  return deps;
}

/** Global kill switch (hardcoded config, per environment). */
export const gathererEnabled = () => GATHERER_CONFIG.enabledIn[getAppEnv()];

const json = (value: unknown) => value as Prisma.InputJsonValue;
const asItems = (value: unknown): ChecklistItemId[] =>
  Array.isArray(value)
    ? value.filter((v): v is ChecklistItemId => CHECKLIST_ITEMS.includes(v as ChecklistItemId))
    : [];

// ── owner contact (owner-only guardrail) ───────────────────────────────────────

export interface OwnerContact {
  userId: string;
  phone: string;
  name: string;
  businessName: string;
}

/**
 * The ONLY destination the Gatherer ever uses: the business owner's own verified phone (User.phone with
 * isPhoneVerified). No tool, route or prompt can supply a phone number. Returns null when there is none.
 */
export async function ownerContact(db: Db, businessId: string): Promise<OwnerContact | null> {
  const business = await db.business.findUnique({
    where: { id: businessId },
    select: {
      name: true,
      user: { select: { id: true, phone: true, isPhoneVerified: true, firstName: true } },
    },
  });
  const user = business?.user;
  if (!user?.isPhoneVerified || !user.phone) return null;
  const parsed = normalizePhone(user.phone);
  if (!parsed || parsed.ext) return null;
  return {
    userId: user.id,
    phone: parsed.e164,
    name: user.firstName?.trim() || 'ji',
    businessName: business!.name,
  };
}

// ── state ──────────────────────────────────────────────────────────────────────

export async function ensureState(db: Db, businessId: string): Promise<GathererState> {
  const existing = await db.gathererState.findUnique({ where: { businessId } });
  if (existing) return existing;
  const business = await db.business.findUnique({ where: { id: businessId }, select: { userId: true } });
  if (!business) throw new GathererError('NOT_FOUND', 'No such business.');
  return db.gathererState.upsert({
    where: { businessId },
    create: { businessId, ownerUserId: business.userId },
    update: {},
  });
}

async function logAction(
  db: Db,
  input: {
    businessId: string;
    type: GathererActionType;
    status: GathererAction['status'];
    reason: string;
    targetItems?: ChecklistItemId[];
    outcome?: string;
    actor?: string;
    costUsd?: number;
    details?: Record<string, unknown>;
    callId?: string | null;
  },
) {
  return db.gathererAction.create({
    data: {
      businessId: input.businessId,
      type: input.type,
      status: input.status,
      reason: input.reason.slice(0, 4000),
      targetItems: json(input.targetItems ?? []),
      outcome: input.outcome?.slice(0, 4000) ?? null,
      actor: input.actor ?? 'gatherer',
      costUsd: input.costUsd ?? 0,
      details: input.details ? json(input.details) : undefined,
      executedAt: new Date(),
      callId: input.callId ?? null,
    },
  });
}

/** Cancel every scheduled outreach for a business (rows + Redis jobs). */
export async function cancelScheduled(db: Db, businessId: string, why: string) {
  const pending = await db.gathererAction.findMany({
    where: { businessId, status: 'SCHEDULED' },
    select: { id: true },
  });
  if (pending.length)
    await db.gathererAction.updateMany({
      where: { id: { in: pending.map((p) => p.id) }, status: 'SCHEDULED' },
      data: { status: 'CANCELLED', outcome: `Cancelled: ${why}`.slice(0, 1000) },
    });
  for (const p of pending) await dequeueAction(p.id).catch(() => {});
  return pending.length;
}

// ── guardrails ─────────────────────────────────────────────────────────────────

const ATTEMPTED = ['RUNNING', 'SENT', 'COMPLETED', 'FAILED'] as const;

async function attemptsSince(
  db: Db,
  businessId: string,
  type: 'CALL' | 'WHATSAPP',
  since: Date,
  excludeId?: string,
) {
  const rows = await db.gathererAction.findMany({
    where: {
      businessId,
      type,
      status: { in: [...ATTEMPTED] },
      executedAt: { gte: since },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { executedAt: true },
  });
  return rows.map((r) => r.executedAt).filter((d): d is Date => Boolean(d));
}

export interface GuardResult {
  ok: boolean;
  reason: string;
  /** True when another slot later makes sense; false = stop this outreach. */
  retry: boolean;
}

/** Every check that must pass right before an outreach goes out. */
export async function guard(
  db: Db,
  state: GathererState,
  type: 'CALL' | 'WHATSAPP',
  now: Date,
  excludeActionId?: string,
): Promise<GuardResult> {
  if (!gathererEnabled())
    return { ok: false, reason: 'Global kill switch is off for this environment.', retry: false };
  if (state.status === 'OPTED_OUT') return { ok: false, reason: 'Owner opted out.', retry: false };
  if (state.status === 'PAUSED')
    return { ok: false, reason: `Paused by ${state.pausedBy ?? 'someone'}.`, retry: false };
  if (state.status === 'DONE')
    return { ok: false, reason: 'Onboarding checklist is complete.', retry: false };
  if (!(await ownerContact(db, state.businessId)))
    return {
      ok: false,
      reason: 'Owner has no verified phone; the Gatherer contacts nobody else.',
      retry: false,
    };
  if (state.lastStopAt && sameIstDay(now, state.lastStopAt))
    return {
      ok: false,
      reason: 'Owner said stop today; no outreach for the rest of this IST day.',
      retry: true,
    };
  if (!insideCallingWindow(now))
    return { ok: false, reason: 'Outside 10:00–19:00 Asia/Kolkata.', retry: true };
  const today = istDayStart(now);
  if (type === 'CALL') {
    const recent = await attemptsSince(
      db,
      state.businessId,
      'CALL',
      new Date(now.getTime() - 86_400_000),
      excludeActionId,
    );
    if (recent.filter((t) => t >= today).length >= GATHERER_CONFIG.maxCallsPerDay)
      return {
        ok: false,
        reason: `Daily cap reached (${GATHERER_CONFIG.maxCallsPerDay} calls).`,
        retry: true,
      };
    const last = recent.reduce<Date | null>((a, b) => (!a || b > a ? b : a), null);
    if (last && now.getTime() - last.getTime() < GATHERER_CONFIG.minCallSpacingMinutes * 60_000)
      return {
        ok: false,
        reason: `Less than ${GATHERER_CONFIG.minCallSpacingMinutes / 60}h since the last call.`,
        retry: true,
      };
  } else {
    const sent = await attemptsSince(db, state.businessId, 'WHATSAPP', today, excludeActionId);
    if (sent.length >= GATHERER_CONFIG.maxWhatsAppPerDay)
      return {
        ok: false,
        reason: `Daily cap reached (${GATHERER_CONFIG.maxWhatsAppPerDay} WhatsApp follow-ups).`,
        retry: false,
      };
  }
  return { ok: true, reason: 'All guardrails passed.', retry: false };
}

// ── status ─────────────────────────────────────────────────────────────────────

export function serializeAction(a: GathererAction, full = false) {
  return {
    id: a.id,
    type: a.type,
    status: a.status,
    actor: a.actor,
    scheduled_at: a.scheduledAt?.toISOString() ?? null,
    scheduled_local: formatIst(a.scheduledAt),
    executed_at: a.executedAt?.toISOString() ?? null,
    reason: a.reason,
    target_items: asItems(a.targetItems),
    outcome: a.outcome,
    cost_usd: a.costUsd,
    call_id: a.callId,
    message_id: a.messageId,
    ...(full ? { details: a.details ?? null } : {}),
    created_at: a.createdAt.toISOString(),
  };
}

export async function getStatus(db: Db, businessId: string) {
  const state = await ensureState(db, businessId);
  const checklist = await computeChecklist(db, businessId, state.answers);
  const next = await db.gathererAction.findFirst({
    where: { businessId, status: 'SCHEDULED' },
    orderBy: { scheduledAt: 'asc' },
  });
  const persona = deps ? await deps.knowledge.read(businessId, PERSONA_NOTE_PATH).catch(() => null) : null;
  const owner = await ownerContact(db, businessId);
  return {
    status: state.status,
    kill_switch_on: !gathererEnabled(),
    opted_out: state.status === 'OPTED_OUT',
    opted_out_at: state.optedOutAt?.toISOString() ?? null,
    opted_out_via: state.optedOutVia,
    paused_by: state.status === 'PAUSED' ? state.pausedBy : null,
    pause_reason: state.status === 'PAUSED' ? state.pauseReason : null,
    completed_at: state.completedAt?.toISOString() ?? null,
    owner_reachable: Boolean(owner),
    owner_phone_masked: owner ? `${owner.phone.slice(0, 3)}******${owner.phone.slice(-3)}` : null,
    checklist,
    persona_path: PERSONA_NOTE_PATH,
    persona_updated_at: state.personaUpdatedAt?.toISOString() ?? null,
    persona,
    next_contact: next ? serializeAction(next) : null,
    limits: {
      window: '10:00–19:00 Asia/Kolkata',
      max_calls_per_day: GATHERER_CONFIG.maxCallsPerDay,
      min_call_spacing_minutes: GATHERER_CONFIG.minCallSpacingMinutes,
      max_whatsapp_per_day: GATHERER_CONFIG.maxWhatsAppPerDay,
      opt_out: `Press ${OPT_OUT_DIGIT} on any call, or reply STOP / रुको / band karo on WhatsApp.`,
    },
  };
}

export async function listActions(
  db: Db,
  businessId: string,
  opts: { limit?: number; type?: GathererActionType } = {},
) {
  const rows = await db.gathererAction.findMany({
    where: { businessId, ...(opts.type ? { type: opts.type } : {}) },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(opts.limit ?? 20, 1), 100),
  });
  return rows.map((r) => serializeAction(r));
}

export async function getAction(db: Db, businessId: string, actionId: string) {
  const row = await db.gathererAction.findFirst({ where: { id: actionId, businessId } });
  if (!row) throw new GathererError('NOT_FOUND', 'No Data Gatherer action with that id.');
  return row;
}

// ── planning ───────────────────────────────────────────────────────────────────

async function recentHistory(db: Db, businessId: string) {
  const rows = await db.gathererAction.findMany({
    where: { businessId, type: { in: ['CALL', 'WHATSAPP', 'OPT_OUT', 'PAUSE', 'RESUME'] } },
    orderBy: { createdAt: 'desc' },
    take: 6,
  });
  return rows
    .map((r) =>
      `${r.type} ${r.status} ${formatIst(r.executedAt ?? r.scheduledAt) ?? ''} ${r.outcome ?? ''}`.trim(),
    )
    .join('; ');
}

function fallbackReason(
  channel: 'call' | 'whatsapp',
  checklist: Checklist,
  targets: ChecklistItem[],
  at: Date,
) {
  return `Onboarding is ${checklist.percent}% complete (${checklist.doneCount}/${checklist.total}). ${
    channel === 'call' ? 'Calling' : 'Messaging'
  } the owner at ${formatIst(at)} IST to ask for ${targets.map((t) => t.label).join(', ')}: ${targets
    .map((t) => t.why)
    .join(
      '; ',
    )}. Checked: inside 10:00–19:00 IST, under the daily cap, at least 2h since the last call, owner not opted out or paused.`;
}

async function markDone(db: Db, businessId: string) {
  await db.gathererState.update({ where: { businessId }, data: { status: 'DONE', completedAt: new Date() } });
  const cancelled = await cancelScheduled(db, businessId, 'checklist complete');
  await logAction(db, {
    businessId,
    type: 'SKIP',
    status: 'COMPLETED',
    reason: 'Checklist reached 100%. Done means done: all outreach stopped.',
    outcome: `Cancelled ${cancelled} scheduled actions.`,
  });
}

/**
 * Make sure exactly one CALL is scheduled at the next allowed slot (or none, when outreach must stop).
 * Safe to call repeatedly. `now` is injectable for verification.
 */
export async function planNext(businessId: string, now = new Date()): Promise<GathererAction | null> {
  const { prisma } = rt();
  const state = await ensureState(prisma, businessId);
  if (!gathererEnabled() || state.status !== 'ACTIVE') {
    await cancelScheduled(
      prisma,
      businessId,
      `not active (${gathererEnabled() ? state.status : 'kill switch'})`,
    );
    return null;
  }
  if (!(await ownerContact(prisma, businessId))) return null;
  const checklist = await computeChecklist(prisma, businessId, state.answers);
  if (checklist.complete) {
    await markDone(prisma, businessId);
    return null;
  }
  const existing = await prisma.gathererAction.findFirst({
    where: { businessId, type: 'CALL', status: 'SCHEDULED' },
  });
  if (existing) return existing;

  const attempts = await attemptsSince(prisma, businessId, 'CALL', new Date(now.getTime() - 3 * 86_400_000));
  const at = nextCallSlot(now, { callAttempts: attempts, lastStopAt: state.lastStopAt });
  const targets = pickTargets(checklist, 'call', GATHERER_CONFIG.itemsPerCall);
  const reason = await askGatherer(
    buildReasonPrompt({
      channel: 'call',
      percent: checklist.percent,
      targets,
      history: await recentHistory(prisma, businessId),
    }),
    () => fallbackReason('call', checklist, targets, at),
    250,
  );
  const action = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`data-gatherer:${businessId}`}))`;
    const again = await tx.gathererAction.findFirst({
      where: { businessId, type: 'CALL', status: 'SCHEDULED' },
    });
    if (again) return again;
    return tx.gathererAction.create({
      data: {
        businessId,
        type: 'CALL',
        status: 'SCHEDULED',
        scheduledAt: at,
        reason: reason.text.slice(0, 4000),
        targetItems: json(targets.map((t) => t.id)),
        costUsd: reason.costUsd,
        details: json({ reasonModel: reason.model }),
      },
    });
  });
  await enqueueAction(action.id, action.scheduledAt ?? at).catch((e) =>
    console.warn('[data-gatherer] enqueue failed', action.id, e),
  );
  return action;
}

async function scheduleWhatsAppFollowUp(businessId: string, afterCall: GathererAction, now: Date) {
  const { prisma } = rt();
  const state = await prisma.gathererState.findUnique({ where: { businessId } });
  if (!state) return null;
  const at = new Date(now.getTime() + GATHERER_CONFIG.whatsAppFollowUpDelayMinutes * 60_000);
  if (!(await guard(prisma, state, 'WHATSAPP', at)).ok) return null;
  if (await prisma.gathererAction.findFirst({ where: { businessId, type: 'WHATSAPP', status: 'SCHEDULED' } }))
    return null;
  const checklist = await computeChecklist(prisma, businessId, state.answers);
  const targets = pickTargets(checklist, 'whatsapp', GATHERER_CONFIG.itemsPerWhatsApp);
  if (!targets.length) return null;
  const action = await prisma.gathererAction.create({
    data: {
      businessId,
      type: 'WHATSAPP',
      status: 'SCHEDULED',
      scheduledAt: at,
      reason: `Follow-up to call ${afterCall.id}: send the owner the written asks and in-app links for ${targets
        .map((t) => t.label)
        .join(
          ', ',
        )}, because connections and uploads can only be done through the app's own flows, not by voice.`,
      targetItems: json(targets.map((t) => t.id)),
    },
  });
  await enqueueAction(action.id, at).catch(() => {});
  return action;
}

// ── execution ──────────────────────────────────────────────────────────────────

function openingLine(owner: OwnerContact, targets: ChecklistItem[]) {
  const first = targets[0];
  const ask = first ? ` ${first.ask} Ye isliye chahiye ${first.why}.` : '';
  return `Namaste ${owner.name}, main Chintu ka Data Gatherer bol raha hoon, Chintu ka AI agent. ${OPT_OUT_NOTICE} Aapka Chintu setup poora karna hai, kuch seedhe sawaal puchhunga.${ask}`;
}

function whatsAppBody(owner: OwnerContact, checklist: Checklist, targets: ChecklistItem[]) {
  const lines = targets.map(
    (t, i) => `${i + 1}. *${t.label}*: ${t.ask}\n   Kyun: ${t.why}.${t.link ? `\n   Link: ${t.link}` : ''}`,
  );
  return [
    `Namaste ${owner.name}, main Chintu ka Data Gatherer (AI agent) hoon. Aapka setup ${checklist.percent}% poora hai. Bas ye cheezein chahiye:`,
    ...lines,
    'Main kabhi password, OTP ya card number nahi maangunga. Connection sirf app ke link se hota hai.',
    'Messages aur calls band karne ke liye STOP / रुको / band karo likh kar reply karein.',
  ].join('\n\n');
}

/** Scheduler fire. Claims the row, re-checks every guardrail, then dials or sends. */
export async function fireAction(actionId: string, now = new Date()): Promise<GathererAction | null> {
  const d = rt();
  const { prisma } = d;
  const claimed = await prisma.gathererAction.updateMany({
    where: { id: actionId, status: 'SCHEDULED' },
    data: { status: 'RUNNING' },
  });
  if (!claimed.count) return null;
  const action = await prisma.gathererAction.findUniqueOrThrow({ where: { id: actionId } });
  const state = await ensureState(prisma, action.businessId);
  const type = action.type === 'WHATSAPP' ? 'WHATSAPP' : 'CALL';
  const check = await guard(prisma, state, type, now, action.id);
  if (!check.ok) {
    const skipped = await prisma.gathererAction.update({
      where: { id: action.id },
      data: { status: 'SKIPPED', outcome: `Guardrail: ${check.reason}` },
    });
    if (check.retry && type === 'CALL') await planNext(action.businessId, now);
    return skipped;
  }
  const checklist = await computeChecklist(prisma, action.businessId, state.answers);
  if (checklist.complete) {
    await prisma.gathererAction.update({
      where: { id: action.id },
      data: { status: 'SKIPPED', outcome: 'Checklist complete.' },
    });
    await markDone(prisma, action.businessId);
    return null;
  }
  const owner = (await ownerContact(prisma, action.businessId))!;
  const stored = asItems(action.targetItems);
  const stillOpen = checklist.items.filter((i) => stored.includes(i.id) && i.status !== 'done');
  const targets = (
    stillOpen.length ? stillOpen : pickTargets(checklist, type === 'CALL' ? 'call' : 'whatsapp', 99)
  ).slice(0, type === 'CALL' ? GATHERER_CONFIG.itemsPerCall : GATHERER_CONFIG.itemsPerWhatsApp);

  // executedAt is set before dialling/sending so a concurrent fire counts this attempt in caps and spacing.
  await prisma.gathererAction.update({ where: { id: action.id }, data: { executedAt: now } });

  if (type === 'CALL') {
    const opening = openingLine(owner, targets);
    try {
      const call = await d.startCall({
        businessId: action.businessId,
        to: owner.phone,
        playbackUrl: await speak(opening),
        idempotencyKey: `gatherer-${action.id}`,
      });
      const updated = await prisma.gathererAction.update({
        where: { id: action.id },
        data: {
          status: 'SENT',
          callId: call.id,
          targetItems: json(targets.map((t) => t.id)),
          outcome: `Dialled via ${call.provider} (call ${call.id}, ${call.status}).`,
          details: json({
            opening,
            transcript: [{ role: 'agent', text: opening, at: now.toISOString() }],
            turns: 0,
            silences: 0,
          }),
        },
      });
      await scheduleWhatsAppFollowUp(action.businessId, updated, now);
      await planNext(action.businessId, now);
      return updated;
    } catch (error) {
      const failed = await prisma.gathererAction.update({
        where: { id: action.id },
        data: {
          status: 'FAILED',
          outcome: `Dial failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000),
        },
      });
      await planNext(action.businessId, now);
      return failed;
    }
  }

  const body = whatsAppBody(owner, checklist, targets);
  try {
    const sent = await d.sendOwnerMessage({
      businessId: action.businessId,
      ownerUserId: owner.userId,
      to: owner.phone,
      body,
    });
    return await prisma.gathererAction.update({
      where: { id: action.id },
      data: {
        status: sent.status === 'FAILED' ? 'FAILED' : 'SENT',
        messageId: sent.messageId,
        targetItems: json(targets.map((t) => t.id)),
        outcome: `Sent on ${sent.channel} (${sent.status}).`,
        details: json({ body }),
      },
    });
  } catch (error) {
    return prisma.gathererAction.update({
      where: { id: action.id },
      data: {
        status: 'FAILED',
        outcome: `Send failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000),
      },
    });
  }
}

// ── opt-out / pause / resume ───────────────────────────────────────────────────

export async function optOut(db: Db, businessId: string, via: string, actor: string) {
  const now = new Date();
  await ensureState(db, businessId);
  await db.gathererState.update({
    where: { businessId },
    data: { status: 'OPTED_OUT', optedOutAt: now, optedOutVia: via, lastStopAt: now },
  });
  const cancelled = await cancelScheduled(db, businessId, `owner opted out (${via})`);
  return logAction(db, {
    businessId,
    type: 'OPT_OUT',
    status: 'COMPLETED',
    actor,
    reason: `Owner opted out via ${via}. Opt-out is permanent until the owner turns the Data Gatherer back on in the app or through MCP.`,
    outcome: `Cancelled ${cancelled} scheduled actions.`,
    details: { via, at: now.toISOString() },
  });
}

export async function pause(db: Db, businessId: string, actor: string, reason: string) {
  const state = await ensureState(db, businessId);
  if (state.status !== 'OPTED_OUT')
    await db.gathererState.update({
      where: { businessId },
      data: { status: 'PAUSED', pausedAt: new Date(), pausedBy: actor, pauseReason: reason.slice(0, 500) },
    });
  const cancelled = await cancelScheduled(db, businessId, `paused by ${actor}`);
  return logAction(db, {
    businessId,
    type: 'PAUSE',
    status: 'COMPLETED',
    actor,
    reason: `Paused by ${actor}: ${reason}. A pause always wins over the Gatherer; it never resumes itself.`,
    outcome:
      state.status === 'OPTED_OUT'
        ? 'Already opted out; stays opted out.'
        : `Cancelled ${cancelled} scheduled actions.`,
  });
}

/** Resume. Turning outreach back on after an opt-out is owner-only (app or MCP as the owner). */
export async function resume(db: Db, businessId: string, actor: string, isOwner: boolean) {
  const state = await ensureState(db, businessId);
  if (state.status === 'OPTED_OUT' && !isOwner)
    throw new GathererError(
      'FORBIDDEN',
      'The owner opted out. Only the owner can turn the Data Gatherer back on.',
    );
  await db.gathererState.update({
    where: { businessId },
    data: {
      status: 'ACTIVE',
      pausedAt: null,
      pausedBy: null,
      pauseReason: null,
      optedOutAt: null,
      optedOutVia: null,
      completedAt: null,
    },
  });
  return logAction(db, {
    businessId,
    type: 'RESUME',
    status: 'COMPLETED',
    actor,
    reason: `Resumed by ${actor}${state.status === 'OPTED_OUT' ? ' (owner re-enabled after opt-out)' : ''}. Still no outreach on a day the owner said stop.`,
  });
}

// ── accountability ─────────────────────────────────────────────────────────────

export async function challenge(
  db: Db,
  businessId: string,
  input: { question: string; askedBy: string; actionId?: string },
) {
  const status = await getStatus(db, businessId);
  const action = input.actionId ? await getAction(db, businessId, input.actionId) : null;
  const recent = await listActions(db, businessId, { limit: 8 });
  const open = status.checklist.items.filter((i) => i.status !== 'done');
  const context = [
    `State: ${status.status}${status.paused_by ? ` (paused by ${status.paused_by})` : ''}; kill switch ${status.kill_switch_on ? 'ON (no outreach)' : 'off'}.`,
    `Checklist: ${status.checklist.percent}% done. Open items: ${open.map((i) => `${i.label} [${i.status}] (why: ${i.why})`).join('; ') || 'none'}.`,
    status.next_contact
      ? `Next contact: ${status.next_contact.type} at ${status.next_contact.scheduled_local} IST. Reason: ${status.next_contact.reason}`
      : 'Next contact: none scheduled.',
    action ? `Action in question: ${JSON.stringify(serializeAction(action))}` : '',
    `Recent actions: ${recent.map((a) => `${a.type}/${a.status} ${a.scheduled_local ?? a.executed_at ?? ''}: ${a.reason}`).join(' | ')}`,
    `Limits: ${JSON.stringify(status.limits)}`,
  ].join('\n');
  const answer = await askGatherer(
    buildChallengePrompt({ askedBy: input.askedBy, question: input.question, context }),
    () => {
      const what = action
        ? `Action ${action.id} (${action.type}, ${action.status}) targets ${asItems(action.targetItems).join(', ') || 'no checklist items'}. Logged reason: ${action.reason}`
        : status.next_contact
          ? `My next step is a ${status.next_contact.type} at ${status.next_contact.scheduled_local} IST. Logged reason: ${status.next_contact.reason}`
          : `Nothing is scheduled right now (state ${status.status}).`;
      return `${what} I am doing this because onboarding is ${status.checklist.percent}% complete and these items are still open: ${open
        .slice(0, 4)
        .map((i) => `${i.label} (${i.why})`)
        .join(
          '; ',
        )}. Guardrails: I only contact the signed-up owner on their verified phone, only 10:00–19:00 IST, at most ${GATHERER_CONFIG.maxCallsPerDay} calls (2h apart) and ${GATHERER_CONFIG.maxWhatsAppPerDay} WhatsApp messages a day; pressing ${OPT_OUT_DIGIT} or replying STOP opts out permanently. To stop me, use prepare_gatherer_pause; a supervisor's pause always wins.`;
    },
    500,
  );
  const logged = await logAction(db, {
    businessId,
    type: 'CHALLENGE',
    status: 'COMPLETED',
    actor: input.askedBy,
    reason: input.question,
    outcome: answer.text,
    costUsd: answer.costUsd,
    targetItems: action ? asItems(action.targetItems) : [],
    details: { actionId: action?.id ?? null, model: answer.model, fallback: answer.fallback },
  });
  return { answer: answer.text, logged_action_id: logged.id, model: answer.model };
}

// ── persona ────────────────────────────────────────────────────────────────────

async function personaContext(db: Db, businessId: string, state: GathererState) {
  const [business, services, staff, checklist] = await Promise.all([
    db.business.findUnique({
      where: { id: businessId },
      select: {
        name: true,
        industry: true,
        about: true,
        address: true,
        phone: true,
        email: true,
        website: true,
        brandColor: true,
      },
    }),
    db.service.findMany({
      where: { businessId, active: true },
      select: { name: true, priceAmount: true, currency: true, durationMinutes: true },
      take: 30,
    }),
    db.staff.findMany({ where: { businessId, active: true }, select: { name: true, title: true }, take: 30 }),
    computeChecklist(db, businessId, state.answers),
  ]);
  const answers = readAnswers(state.answers);
  return {
    checklist,
    text: [
      `Business: ${JSON.stringify(business)}`,
      `Services: ${services.map((s) => `${s.name} (${s.priceAmount != null ? `${s.priceAmount / 100} ${s.currency}` : 'price on request'}, ${s.durationMinutes}m)`).join('; ') || 'none'}`,
      `Staff: ${staff.map((s) => `${s.name}${s.title ? ` (${s.title})` : ''}`).join('; ') || 'none'}`,
      `Owner answers: ${
        Object.entries(answers)
          .map(([k, v]) => `${k}: ${v!.value}`)
          .join('; ') || 'none'
      }`,
      `Checklist: ${checklist.items.map((i) => `${i.label}=${i.status}${i.detail ? ` (${i.detail})` : ''}`).join('; ')}`,
    ].join('\n'),
  };
}

function fallbackPersona(ctx: { checklist: Checklist; text: string }) {
  const by = (id: ChecklistItemId) => ctx.checklist.items.find((i) => i.id === id)!;
  const line = (id: ChecklistItemId) => by(id).detail ?? (by(id).status === 'done' ? 'On file' : 'Unknown');
  const channels: ChecklistItemId[] = [
    'whatsapp',
    'messages_history',
    'email',
    'website',
    'payments',
    'permissions',
  ];
  return [
    '## Summary',
    `${line('business_name')}. ${line('business_type')}.`,
    '## Services and prices',
    line('services_catalogue'),
    '## Hours and location',
    `${line('address_location')}. Hours: ${line('hours')}.`,
    '## People',
    `Staff: ${line('staff')}.`,
    '## Customers',
    line('customers'),
    '## Channels and connections',
    channels.map((id) => `- ${ITEM_DEFINITIONS[id].label}: ${by(id).status}`).join('\n'),
    '## Gaps still open',
    ctx.checklist.items
      .filter((i) => i.status !== 'done')
      .map((i) => `- ${i.label} (${i.status})`)
      .join('\n') || 'None',
  ].join('\n\n');
}

/** (Re)generate persona.md in the business's knowledge-base vault when its inputs changed. */
export async function regeneratePersona(businessId: string, opts: { force?: boolean } = {}) {
  const d = rt();
  const state = await ensureState(d.prisma, businessId);
  const ctx = await personaContext(d.prisma, businessId, state);
  const hash = createHash('sha256').update(ctx.text).digest('hex').slice(0, 32);
  if (!opts.force && state.personaHash === hash) return { written: false, path: PERSONA_NOTE_PATH };
  const result = await askGatherer(buildPersonaPrompt(ctx.text), () => fallbackPersona(ctx), 1200);
  const today = new Date().toISOString().slice(0, 10);
  const body = result.text.replace(/^```[a-z]*\n?|```$/g, '').trim();
  const markdown = `---\ntype: "persona"\nbusiness_id: "${businessId}"\ngenerated_by: "data-gatherer"\nmodel: "${result.model}"\nchecklist_percent: ${ctx.checklist.percent}\nupdated: ${today}\n---\n\n# Business persona\n\n${body}\n`;
  await d.knowledge.write(businessId, PERSONA_NOTE_PATH, markdown);
  await d.prisma.gathererState.update({
    where: { businessId },
    data: { personaHash: hash, personaUpdatedAt: new Date() },
  });
  await logAction(d.prisma, {
    businessId,
    type: 'PERSONA',
    status: 'COMPLETED',
    reason: 'New business data arrived, so the persona was regenerated for the other Chintu agents.',
    outcome: `Wrote ${PERSONA_NOTE_PATH} (${ctx.checklist.percent}% checklist).`,
    costUsd: result.costUsd,
    details: { model: result.model, fallback: result.fallback },
  });
  return { written: true, path: PERSONA_NOTE_PATH };
}

const personaRunning = new Set<string>();
function regeneratePersonaSoon(businessId: string) {
  if (personaRunning.has(businessId)) return;
  personaRunning.add(businessId);
  void regeneratePersona(businessId)
    .catch((e) =>
      console.warn('[data-gatherer] persona failed', businessId, e instanceof Error ? e.message : e),
    )
    .finally(() => personaRunning.delete(businessId));
}

/** Looks like a credential, OTP or card number: never stored. */
const SECRET_LIKE = /\b\d{13,19}\b|\botp\b|password|passcode|\bpin\b|cvv/i;

/** Save owner answers into the checklist store, then refresh the persona. */
export async function saveAnswers(
  businessId: string,
  saved: Array<{ item: string; value: string }>,
  source: string,
) {
  const { prisma } = rt();
  const state = await ensureState(prisma, businessId);
  const answers = readAnswers(state.answers) as Record<string, unknown>;
  const accepted: ChecklistItemId[] = [];
  for (const s of saved) {
    const id = s.item as ChecklistItemId;
    const value = String(s.value ?? '')
      .trim()
      .slice(0, 1000);
    if (!CHECKLIST_ITEMS.includes(id) || !value || !ITEM_DEFINITIONS[id].voiceAnswerable) continue;
    if (SECRET_LIKE.test(value)) continue;
    answers[id] = { value, source, at: new Date().toISOString() };
    accepted.push(id);
  }
  if (accepted.length) {
    await prisma.gathererState.update({ where: { businessId }, data: { answers: json(answers) } });
    regeneratePersonaSoon(businessId);
  }
  return accepted;
}

// ── call conversation (Plivo XML) ──────────────────────────────────────────────

const xmlEscape = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const play = (url: string | null) => (url ? `<Play>${xmlEscape(url)}</Play>` : '<Wait length="1"/>');

interface CallDetails {
  opening?: string;
  transcript: Array<{ role: 'agent' | 'owner'; text: string; at: string }>;
  turns: number;
  silences: number;
  saved: string[];
  ended?: string;
}
const readDetails = (v: unknown): CallDetails => {
  const d = (v && typeof v === 'object' ? v : {}) as Partial<CallDetails>;
  return {
    ...d,
    transcript: Array.isArray(d.transcript) ? d.transcript : [],
    turns: d.turns ?? 0,
    silences: d.silences ?? 0,
    saved: Array.isArray(d.saved) ? d.saved : [],
  };
};

/** Text → public audio URL (Gemini TTS, ephemeral). Null when speech is unavailable (offline / provider error). */
async function speak(text: string): Promise<string | null> {
  const d = rt();
  try {
    return storeGathererAudio(d.publicBaseUrl, await d.synthesize(text));
  } catch (error) {
    console.warn('[data-gatherer] speech unavailable', error instanceof Error ? error.message : error);
    return null;
  }
}

function turnUrl(callId: string) {
  return `${rt().publicBaseUrl}/api/calls/ivr/gatherer/turn/${encodeURIComponent(callId)}`;
}

/** Listen for the owner: DTMF (9 = opt-out) or speech. A key press interrupts the audio inside GetInput. */
function listen(callId: string, audio: string | null) {
  const action = xmlEscape(turnUrl(callId));
  return `<GetInput action="${action}" method="POST" inputType="dtmf speech" numDigits="1" language="en-IN" executionTimeout="20" digitEndTimeout="5" speechEndTimeout="2" redirect="true">${play(audio)}</GetInput><Redirect method="POST">${action}?silence=1</Redirect>`;
}

async function endCall(action: GathererAction, details: CallDetails, text: string, why: string) {
  const audio = await speak(text);
  details.transcript.push({ role: 'agent', text, at: new Date().toISOString() });
  details.ended = why;
  await rt().prisma.gathererAction.update({ where: { id: action.id }, data: { details: json(details) } });
  return `${play(audio)}<Hangup/>`;
}

/**
 * Plivo answer for a Gatherer call (hooked into calling/plivo-router). Returns null when the call is not ours.
 * `openingAudio` is the opening line's audio the calling service stored before dialling.
 */
export async function answerCall(callId: string, openingAudio: string | null): Promise<string | null> {
  if (!deps) return null;
  const action = await deps.prisma.gathererAction.findFirst({ where: { callId, type: 'CALL' } });
  if (!action) return null;
  const state = await ensureState(deps.prisma, action.businessId);
  if (!gathererEnabled() || state.status !== 'ACTIVE') return '<Hangup reason="rejected"/>';
  return listen(callId, openingAudio);
}

const SPOKEN_STOP = /^(stop|band karo|mat karo|call mat karo|ruko)\b|बंद करो|रुको|कॉल मत/iu;

/** One conversation turn (POST /api/calls/ivr/gatherer/turn/:callId). Returns the Plivo XML body. */
export async function callTurn(
  callId: string,
  input: { digits: string; speech: string; silence: boolean },
): Promise<string> {
  const d = rt();
  const action = await d.prisma.gathererAction.findFirst({ where: { callId, type: 'CALL' } });
  if (!action) return '<Hangup/>';
  const details = readDetails(action.details);

  // Press 9 at any point: permanent opt-out, cancel every job, polite goodbye, hang up.
  if (input.digits.includes(OPT_OUT_DIGIT)) {
    await optOut(d.prisma, action.businessId, 'call_dtmf_9', 'owner');
    return endCall(action, details, OPT_OUT_GOODBYE, 'opt-out (pressed 9)');
  }
  const state = await ensureState(d.prisma, action.businessId);
  if (!gathererEnabled() || state.status !== 'ACTIVE')
    return endCall(
      action,
      details,
      'Theek hai, abhi ke liye itna hi. Dhanyavaad!',
      `stopped (${state.status})`,
    );

  const speech = input.speech.trim().slice(0, 1500);
  if (!speech) {
    details.silences += 1;
    if (details.silences > GATHERER_CONFIG.maxSilencesPerCall)
      return endCall(
        action,
        details,
        'Lagta hai aap abhi busy ho. Main details WhatsApp par bhej dunga. Dhanyavaad!',
        'no reply',
      );
    const nudge = 'Kya aap mujhe sun pa rahe ho? Aap bol sakte ho, ya calls band karne ke liye 9 dabaiye.';
    details.transcript.push({ role: 'agent', text: nudge, at: new Date().toISOString() });
    await d.prisma.gathererAction.update({ where: { id: action.id }, data: { details: json(details) } });
    return listen(callId, await speak(nudge));
  }

  details.turns += 1;
  details.transcript.push({ role: 'owner', text: speech, at: new Date().toISOString() });
  // A spoken "stop" is honoured like the key press.
  if (SPOKEN_STOP.test(speech)) {
    await optOut(d.prisma, action.businessId, 'call_spoken_stop', 'owner');
    return endCall(action, details, OPT_OUT_GOODBYE, 'opt-out (said stop)');
  }

  const checklist = await computeChecklist(d.prisma, action.businessId, state.answers);
  const targetIds = asItems(action.targetItems);
  const targets = checklist.items.filter((i) => targetIds.includes(i.id) && !details.saved.includes(i.id));
  // Other open items the owner can answer by voice: anything they volunteer for these is saved too.
  const otherItems = checklist.items.filter(
    (i) =>
      i.voiceAnswerable && i.status !== 'done' && !targetIds.includes(i.id) && !details.saved.includes(i.id),
  );
  const owner = await ownerContact(d.prisma, action.businessId);
  const turnsLeft = GATHERER_CONFIG.maxTurnsPerCall - details.turns;

  const llm = await askGatherer(
    buildCallTurnPrompt({
      ownerName: owner?.name ?? 'ji',
      businessName: owner?.businessName ?? 'aapka business',
      targets,
      otherItems,
      transcript: details.transcript,
      turnsLeft,
    }),
    () => {
      // Offline: the owner's words answer the first open voice item; then ask the next one with its reason.
      const current = targets.find((t) => t.voiceAnswerable);
      const next = targets.find((t) => t !== current);
      return JSON.stringify({
        reply: next
          ? `Theek hai. ${next.ask} Ye isliye chahiye ${next.why}.`
          : 'Theek hai, ho gaya. Baaki links main WhatsApp par bhej dunga.',
        saved: current ? [{ item: current.id, value: speech }] : [],
        end_call: !next,
      });
    },
    400,
  );
  const parsed = parseJsonObject(llm.text) ?? {};
  const reply =
    typeof parsed.reply === 'string' && parsed.reply.trim()
      ? parsed.reply.trim().slice(0, 500)
      : 'Theek hai. Baaki details main WhatsApp par bhej dunga.';
  // Volunteered details for any other open voice item count too (saveAnswers still drops non-voice items and secrets).
  const savable = new Set<string>([...targets, ...otherItems].map((i) => i.id));
  const saved = Array.isArray(parsed.saved)
    ? (parsed.saved as Array<{ item?: unknown; value?: unknown }>)
        .filter((s) => savable.has(String(s.item)))
        .map((s) => ({ item: String(s.item), value: String(s.value ?? '') }))
    : [];
  const accepted = await saveAnswers(action.businessId, saved, 'call');
  details.saved = [...details.saved, ...accepted];
  details.transcript.push({ role: 'agent', text: reply, at: new Date().toISOString() });
  await d.prisma.gathererAction.update({
    where: { id: action.id },
    data: { details: json(details), costUsd: { increment: llm.costUsd } },
  });
  if (accepted.length)
    await logAction(d.prisma, {
      businessId: action.businessId,
      type: 'CALL_TURN',
      status: 'COMPLETED',
      callId,
      reason: `Owner answered on call ${callId}; saved to the checklist: ${accepted.map((id) => ITEM_DEFINITIONS[id].label).join(', ')}.`,
      targetItems: accepted,
      outcome: reply,
      costUsd: llm.costUsd,
      details: { model: llm.model, fallback: llm.fallback },
    });
  if (parsed.end_call === true || turnsLeft <= 0)
    return endCall(action, details, reply, 'conversation finished');
  return listen(callId, await speak(reply));
}

/** Plivo hangup for a Gatherer call: record the outcome and plan the next contact. */
export async function callEnded(callId: string, answered: boolean, cause: string) {
  if (!deps) return;
  const action = await deps.prisma.gathererAction.findFirst({ where: { callId, type: 'CALL' } });
  if (!action) return;
  await deps.prisma.gathererAction.update({
    where: { id: action.id },
    data: {
      status: answered ? 'COMPLETED' : 'FAILED',
      outcome: `${action.outcome ?? ''} Ended: ${answered ? 'answered' : `not answered (${cause})`}.`
        .trim()
        .slice(0, 1000),
    },
  });
  await planNext(action.businessId).catch((e) => console.warn('[data-gatherer] plan after hangup failed', e));
}

// ── WhatsApp STOP ──────────────────────────────────────────────────────────────

/**
 * A STOP / रुको / band karo from an owner's verified phone opts every business they own out. Callers only pass
 * messages that reached the Gatherer's own sender conversation (see backend/index.ts).
 */
export async function handleOwnerStop(contactPhone: string): Promise<string[]> {
  if (!deps) return [];
  const phone = normalizePhone(contactPhone)?.e164;
  if (!phone) return [];
  const owners = await deps.prisma.user.findMany({
    where: {
      isPhoneVerified: true,
      phone: { in: [phone, phone.replace(/^\+/, ''), phone.replace(/^\+91/, '')] },
    },
    select: { businesses: { select: { id: true } } },
  });
  const ids = owners.flatMap((o) => o.businesses.map((b) => b.id));
  for (const id of ids) await optOut(deps.prisma, id, 'whatsapp_stop', 'owner');
  return ids;
}

// ── enrolment sweep + startup ──────────────────────────────────────────────────

export async function sweep(now = new Date()) {
  const d = rt();
  if (!gathererEnabled()) return { enrolled: 0, planned: 0 };
  const since = new Date(now.getTime() - GATHERER_CONFIG.autoEnrollWindowDays * 86_400_000);
  const fresh = await d.prisma.business.findMany({
    where: {
      onboardedAt: { not: null },
      createdAt: { gte: since },
      user: { isPhoneVerified: true, phone: { not: null } },
    },
    select: { id: true },
    take: 200,
  });
  const known = new Set(
    (
      await d.prisma.gathererState.findMany({
        where: { businessId: { in: fresh.map((b) => b.id) } },
        select: { businessId: true },
      })
    ).map((s) => s.businessId),
  );
  let enrolled = 0;
  for (const b of fresh)
    if (!known.has(b.id)) {
      await ensureState(d.prisma, b.id);
      enrolled++;
    }
  const active = await d.prisma.gathererState.findMany({
    where: { status: 'ACTIVE' },
    select: { businessId: true },
    take: 500,
  });
  let planned = 0;
  for (const s of active) {
    const action = await planNext(s.businessId, now).catch((e) => {
      console.warn('[data-gatherer] plan failed', s.businessId, e instanceof Error ? e.message : e);
      return null;
    });
    if (action) planned++;
  }
  return { enrolled, planned };
}

export async function startDataGatherer(options: GathererDeps & { redisUrl?: string }) {
  deps = options;
  if (!gathererEnabled()) console.log(`[data-gatherer] kill switch OFF for ${getAppEnv()}: no outreach.`);
  const redisUrl = options.redisUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  try {
    await startGathererScheduler({
      redisUrl,
      fireAction: async (id) => {
        await fireAction(id);
      },
      sweep: async () => {
        await sweep();
      },
      pending: () =>
        options.prisma.gathererAction.findMany({
          where: { status: 'SCHEDULED' },
          select: { id: true, scheduledAt: true },
        }),
    });
  } catch (error) {
    console.warn('[data-gatherer] scheduler failed to start', error instanceof Error ? error.message : error);
  }
  return async () => {
    await stopGathererScheduler();
  };
}
