/**
 * Organiser service: per-business scheduled jobs (CRUD, the 5-job limit, run semantics).
 * Mirrors Hermes `cron/jobs.py` (create/list/update/pause/resume/remove/trigger, mark_job_run, repeat limit) and
 * `cron/scheduler.py` (run_job: one agent turn on the stored prompt, [SILENT] suppresses delivery).
 */
import { createHash } from 'node:crypto';
import { formatIndiaDateTime } from '../../../shared/india-time';
import { chintuLocales, type ChintuLanguage } from '../../../shared/locales';
import type { Prisma, PrismaClient, ScheduledJob, ScheduledJobRun } from '../../generated/prisma/client';
import { runAssistantWithCredits } from '../ai/credit-run';
import { resolveBusinessTimezone } from '../business/hours';
import type { AiEngine } from '../ai/engine';
import { buildRunInstruction, MAX_SCHEDULED_JOBS_PER_BUSINESS, SILENT_MARKER } from './prompt';
import { deliverDueReceptionFollowUps, receptionFollowUpMetadata } from './reception-follow-up-delivery';
import {
  assertTimezone,
  computeNextRun,
  formatInTz,
  parseSchedule,
  ScheduleError,
  type ScheduleKind,
} from './schedule';
import { startScheduler, stopScheduler, syncJob, unscheduleJob } from './scheduler';

type Db = PrismaClient | Prisma.TransactionClient;

export class OrganiserError extends Error {
  constructor(
    readonly code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'LIMIT_REACHED' | 'CONFLICT' | 'UNAVAILABLE',
    message: string,
  ) {
    super(message);
  }
  get status() {
    return { INVALID_ARGUMENT: 400, NOT_FOUND: 404, LIMIT_REACHED: 409, CONFLICT: 409, UNAVAILABLE: 503 }[this.code];
  }
}

/** internal = in-app message; call / whatsapp = also phone or WhatsApp the creator's verified number; local = run log only. */
export const DELIVER_CHANNELS = ['internal', 'call', 'whatsapp', 'local'] as const;
export type DeliverChannel = (typeof DELIVER_CHANNELS)[number];

export interface JobInput {
  name?: string;
  prompt: string;
  schedule: string;
  timezone?: string;
  maxRuns?: number | null;
  deliver?: DeliverChannel;
}

export interface JobPatch {
  name?: string;
  prompt?: string;
  schedule?: string;
  timezone?: string;
  maxRuns?: number | null;
  deliver?: DeliverChannel;
  status?: 'ACTIVE' | 'PAUSED';
}

export interface DeliverInput {
  businessId: string;
  userId: string;
  jobId: string;
  runId: string;
  channel: Exclude<DeliverChannel, 'local'>;
  jobName: string;
  text: string;
}

interface Runtime {
  prisma: PrismaClient;
  engine: AiEngine;
  deliver?: (input: DeliverInput) => Promise<void>;
}
let runtime: Runtime | null = null;
export const getOrganiserPrisma = () => runtime?.prisma ?? null;

/** Tool names a scheduled run may NOT use (Hermes: cron sessions never schedule more cron jobs). */
export const ORGANISER_TOOL_NAMES = new Set<string>();

function badSchedule<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof ScheduleError) throw new OrganiserError('INVALID_ARGUMENT', error.message);
    throw error;
  }
}

async function businessTimezone(db: Db, businessId: string): Promise<string> {
  return resolveBusinessTimezone(db, businessId);
}

/** Runs `fn` in a transaction holding a per-business advisory lock (serialises the 5-job limit check). */
async function withBusinessLock<T>(db: Db, businessId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) {
  const lock = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`organiser:${businessId}`}))`;
    return fn(tx);
  };
  return '$transaction' in db && typeof db.$transaction === 'function'
    ? (db as PrismaClient).$transaction(lock)
    : lock(db as Prisma.TransactionClient);
}

async function assertUnderLimit(tx: Db, businessId: string, excludeId?: string) {
  const count = await tx.scheduledJob.count({
    where: { businessId, status: { in: ['ACTIVE', 'PAUSED'] }, ...(excludeId ? { id: { not: excludeId } } : {}) },
  });
  if (count >= MAX_SCHEDULED_JOBS_PER_BUSINESS)
    throw new OrganiserError(
      'LIMIT_REACHED',
      `This business already has ${MAX_SCHEDULED_JOBS_PER_BUSINESS} scheduled jobs (the maximum). Delete one first.`,
    );
}

function cleanName(name: string | undefined, prompt: string) {
  const value = (name ?? '').trim() || prompt.trim().split(/\s+/).slice(0, 6).join(' ');
  return value.slice(0, 120);
}

/** Validates input and computes the schedule fields without writing (used for previews too). */
export async function planJob(db: Db, businessId: string, input: JobInput) {
  const prompt = input.prompt?.trim();
  if (!prompt) throw new OrganiserError('INVALID_ARGUMENT', 'A task prompt is required.');
  if (prompt.length > 4000) throw new OrganiserError('INVALID_ARGUMENT', 'The task prompt is too long.');
  const timezone = badSchedule(() => assertTimezone(input.timezone?.trim() || ''));
  const parsed = badSchedule(() => parseSchedule(input.schedule, timezone));
  const nextRunAt = computeNextRun(parsed.kind, parsed.expr, timezone);
  if (!nextRunAt) throw new OrganiserError('INVALID_ARGUMENT', 'That schedule has no future run.');
  if (input.maxRuns != null && (!Number.isInteger(input.maxRuns) || input.maxRuns < 1))
    throw new OrganiserError('INVALID_ARGUMENT', 'max_runs must be a positive whole number.');
  return {
    name: cleanName(input.name, prompt),
    prompt,
    scheduleKind: parsed.kind,
    scheduleExpr: parsed.expr,
    scheduleDisplay: parsed.display,
    timezone,
    nextRunAt,
    maxRuns: parsed.kind === 'ONCE' ? 1 : (input.maxRuns ?? null),
    deliver: input.deliver ?? 'internal',
    existing: await db.scheduledJob.count({ where: { businessId, status: { in: ['ACTIVE', 'PAUSED'] } } }),
  };
}

export async function withDefaultTimezone<T extends { timezone?: string }>(db: Db, businessId: string, input: T) {
  return { ...input, timezone: input.timezone?.trim() || (await businessTimezone(db, businessId)) };
}

export async function createJob(db: Db, scope: { businessId: string; userId: string }, input: JobInput) {
  const full = await withDefaultTimezone(db, scope.businessId, input);
  const job = await withBusinessLock(db, scope.businessId, async (tx) => {
    await assertUnderLimit(tx, scope.businessId);
    // `existing` is only for updates; a new job never has one.
    const { existing, ...plan } = await planJob(tx, scope.businessId, full);
    void existing;
    return tx.scheduledJob.create({
      data: { ...plan, businessId: scope.businessId, createdByUserId: scope.userId },
    });
  });
  await syncJob(job).catch((e) => console.warn('[organiser] sync failed', job.id, e));
  return job;
}

export async function createReceptionFollowUpJob(
  db: Prisma.TransactionClient,
  scope: { businessId: string; userId: string },
  input: {
    source: { callId: string; summaryReceiptId: string; followUpIndex: number; fingerprint: string };
    runAt: Date;
    timezone: string;
    language: ChintuLanguage;
    name: string;
  },
) {
  const source = receptionFollowUpMetadata.parse({ ...input.source, language: input.language });
  const key = createHash('sha256')
    .update(JSON.stringify([scope.businessId, source.summaryReceiptId, source.followUpIndex]))
    .digest('hex');
  return withBusinessLock(db, scope.businessId, async (tx) => {
    if (!(input.runAt.getTime() > Date.now())) {
      throw new OrganiserError('INVALID_ARGUMENT', 'Choose a future time for the reminder.');
    }
    const schedule = input.runAt.toISOString();
    const current = await tx.scheduledJob.findUnique({ where: { receptionFollowUpKey: key } });
    if (current) {
      const stored = receptionFollowUpMetadata.safeParse(current.receptionFollowUp);
      if (
        current.createdByUserId !== scope.userId ||
        current.scheduleExpr !== schedule ||
        current.timezone !== input.timezone ||
        !stored.success ||
        stored.data.callId !== source.callId ||
        stored.data.fingerprint !== source.fingerprint ||
        stored.data.language !== source.language
      ) {
        throw new OrganiserError('CONFLICT', 'This call follow-up already has an approved reminder.');
      }
      return { job: serializeJob(current), reused: true };
    }
    await assertUnderLimit(tx, scope.businessId);
    const { existing, ...plan } = await planJob(tx, scope.businessId, {
      name: input.name,
      prompt: input.name,
      schedule,
      timezone: input.timezone,
      deliver: 'internal',
    });
    void existing;
    const job = await tx.scheduledJob.create({
      data: {
        ...plan,
        scheduleDisplay: formatIndiaDateTime(input.runAt, {
          locale: chintuLocales[source.language].locale,
          timeZone: input.timezone,
        }),
        businessId: scope.businessId,
        createdByUserId: scope.userId,
        receptionFollowUpKey: key,
        receptionFollowUp: source,
      },
    });
    return { job: serializeJob(job), reused: false };
  });
}

export async function getJob(db: Db, businessId: string, id: string) {
  const job = await db.scheduledJob.findFirst({ where: { id, businessId } });
  if (!job) throw new OrganiserError('NOT_FOUND', 'No scheduled job with that id.');
  return job;
}

export async function listJobs(db: Db, businessId: string, opts: { includeDone?: boolean } = {}) {
  return db.scheduledJob.findMany({
    where: { businessId, ...(opts.includeDone ? {} : { status: { in: ['ACTIVE', 'PAUSED'] } }) },
    orderBy: [{ status: 'asc' }, { nextRunAt: 'asc' }],
  });
}

export async function listRuns(db: Db, businessId: string, jobId: string, limit = 10) {
  return db.scheduledJobRun.findMany({
    where: { businessId, jobId },
    orderBy: { startedAt: 'desc' },
    take: Math.min(Math.max(limit, 1), 50),
  });
}

export async function updateJob(db: Db, businessId: string, id: string, patch: JobPatch) {
  const job = await withBusinessLock(db, businessId, async (tx) => {
    const current = await getJob(tx, businessId, id);
    if (current.receptionFollowUpKey) {
      throw new OrganiserError(
        'CONFLICT',
        'Remove this call follow-up and approve a new reminder to change it.',
      );
    }
    if (current.status === 'DONE' && patch.status !== 'ACTIVE' && !patch.schedule)
      throw new OrganiserError('CONFLICT', 'This job is finished. Give it a new schedule to reactivate it.');
    if (current.status === 'DONE') await assertUnderLimit(tx, businessId, id);
    const data: Prisma.ScheduledJobUpdateInput = {};
    if (patch.name !== undefined) data.name = cleanName(patch.name, current.prompt);
    if (patch.prompt !== undefined) {
      if (!patch.prompt.trim()) throw new OrganiserError('INVALID_ARGUMENT', 'The task prompt cannot be empty.');
      data.prompt = patch.prompt.trim().slice(0, 4000);
    }
    if (patch.deliver !== undefined) data.deliver = patch.deliver;
    if (patch.maxRuns !== undefined) data.maxRuns = patch.maxRuns;
    const timezone = patch.timezone ? badSchedule(() => assertTimezone(patch.timezone!)) : current.timezone;
    if (patch.timezone) data.timezone = timezone;
    let kind = current.scheduleKind as ScheduleKind;
    let expr = current.scheduleExpr;
    if (patch.schedule) {
      const parsed = badSchedule(() => parseSchedule(patch.schedule!, timezone));
      kind = parsed.kind;
      expr = parsed.expr;
      Object.assign(data, {
        scheduleKind: kind,
        scheduleExpr: expr,
        scheduleDisplay: parsed.display,
        runCount: 0,
        lastRunAt: null,
        ...(kind === 'ONCE' ? { maxRuns: 1 } : {}),
      });
    }
    const status = patch.status ?? (current.status === 'DONE' ? 'ACTIVE' : current.status);
    data.status = status;
    if (status === 'ACTIVE') {
      const next = computeNextRun(kind, expr, timezone, { lastRunAt: patch.schedule ? null : current.lastRunAt });
      if (!next) throw new OrganiserError('INVALID_ARGUMENT', 'That schedule has no future run.');
      data.nextRunAt = next;
    } else data.nextRunAt = null;
    return tx.scheduledJob.update({ where: { id }, data });
  });
  await syncJob(job).catch((e) => console.warn('[organiser] sync failed', job.id, e));
  return job;
}

export async function deleteJob(db: Db, businessId: string, id: string) {
  const job = await getJob(db, businessId, id);
  await db.scheduledJob.delete({ where: { id: job.id } });
  await unscheduleJob(job.id).catch(() => {});
  return job;
}

export function serializeJob(job: ScheduledJob) {
  const followUp = receptionFollowUpMetadata.safeParse(job.receptionFollowUp);
  const nextRunLocal = followUp.success && job.nextRunAt
    ? formatIndiaDateTime(job.nextRunAt, {
        locale: chintuLocales[followUp.data.language].locale,
        timeZone: job.timezone,
      })
    : formatInTz(job.nextRunAt, job.timezone);
  return {
    id: job.id,
    name: job.name,
    prompt: job.prompt,
    schedule: { kind: job.scheduleKind.toLowerCase(), expr: job.scheduleExpr, display: job.scheduleDisplay },
    timezone: job.timezone,
    status: job.status,
    next_run_at: job.nextRunAt?.toISOString() ?? null,
    next_run_local: nextRunLocal,
    last_run_at: job.lastRunAt?.toISOString() ?? null,
    last_status: job.lastStatus,
    last_error: job.lastError,
    run_count: job.runCount,
    max_runs: job.maxRuns,
    deliver: job.deliver,
    created_by_user_id: job.createdByUserId,
    created_at: job.createdAt.toISOString(),
  };
}

export function serializeRun(run: ScheduledJobRun) {
  return {
    id: run.id,
    job_id: run.jobId,
    trigger: run.trigger,
    status: run.status,
    output: run.output,
    error: run.error,
    delivered: run.delivered,
    started_at: run.startedAt.toISOString(),
    finished_at: run.finishedAt?.toISOString() ?? null,
  };
}

/** Scheduler fire: claim atomically, advance the schedule (at-most-once, like Hermes advance_next_run), then run. */
async function fireScheduled(jobId: string) {
  const rt = runtime;
  if (!rt) return;
  const now = new Date();
  const claimed = await rt.prisma.scheduledJob.updateMany({
    where: {
      id: jobId,
      status: 'ACTIVE',
      receptionFollowUpKey: null,
      OR: [{ lastRunAt: null }, { lastRunAt: { lt: new Date(now.getTime() - 30_000) } }],
    },
    data: { lastRunAt: now, runCount: { increment: 1 } },
  });
  if (!claimed.count) {
    const job = await rt.prisma.scheduledJob.findUnique({ where: { id: jobId } });
    if (!job || job.status !== 'ACTIVE' || job.receptionFollowUpKey) await unscheduleJob(jobId);
    return;
  }
  const job = await rt.prisma.scheduledJob.findUniqueOrThrow({ where: { id: jobId } });
  const done = job.scheduleKind === 'ONCE' || (job.maxRuns != null && job.runCount >= job.maxRuns);
  const next = done ? null : computeNextRun(job.scheduleKind, job.scheduleExpr, job.timezone, { after: now });
  const updated = await rt.prisma.scheduledJob.update({
    where: { id: jobId },
    data: { nextRunAt: next, status: done ? 'DONE' : 'ACTIVE' },
  });
  if (done) await unscheduleJob(jobId);
  await executeRun(rt, updated, 'schedule');
}

/** Run now (manual trigger): does not change the schedule or count toward max_runs. */
export async function runJobNow(businessId: string, id: string) {
  const rt = runtime;
  if (!rt) throw new OrganiserError('UNAVAILABLE', 'The Organiser is not running.');
  const job = await getJob(rt.prisma, businessId, id);
  if (job.receptionFollowUpKey) {
    throw new OrganiserError('CONFLICT', 'This call follow-up runs at the approved time.');
  }
  return executeRun(rt, job, 'manual');
}

async function executeRun(rt: Runtime, job: ScheduledJob, trigger: 'schedule' | 'manual') {
  const run = await rt.prisma.scheduledJobRun.create({
    data: { jobId: job.id, businessId: job.businessId, trigger },
  });
  let status: 'OK' | 'SILENT' | 'ERROR' = 'OK';
  let output: string | null = null;
  let error: string | null = null;
  let aiRunId: string | null = null;
  let delivered = false;
  try {
    const tools = rt.engine.tools
      .list()
      .map((t) => t.name)
      .filter((name) => !ORGANISER_TOOL_NAMES.has(name));
    const result = await runAssistantWithCredits(
      rt.prisma,
      rt.engine,
      {
        userId: job.createdByUserId,
        businessId: job.businessId,
        channel: 'organiser',
        actorAgentId: 'organiser',
        messages: [
          {
            role: 'system',
            content: buildRunInstruction(job, formatInTz(new Date(), job.timezone) ?? new Date().toISOString()),
          },
          { role: 'user', content: job.prompt },
        ],
        tools,
      },
      { idempotency_key: `organiser-run-${run.id}` },
      (r) => ({ content: r.content, status: r.status, run_id: r.runId ?? null }),
    );
    aiRunId = typeof result.run_id === 'string' ? result.run_id : null;
    if (typeof result.content === 'string' && result.content.trim()) {
      output = result.content.trim();
      if (output === SILENT_MARKER) status = 'SILENT';
    } else {
      status = 'ERROR';
      error = `AI run did not complete (${String(result.status ?? 'no output')}).`;
    }
  } catch (e) {
    status = 'ERROR';
    error = e instanceof Error ? e.message : String(e);
  }
  const channel = (DELIVER_CHANNELS as readonly string[]).includes(job.deliver) ? (job.deliver as DeliverChannel) : 'internal';
  if (status === 'OK' && output && channel !== 'local' && rt.deliver) {
    try {
      await rt.deliver({
        businessId: job.businessId,
        userId: job.createdByUserId,
        jobId: job.id,
        runId: run.id,
        channel,
        jobName: job.name,
        text: output,
      });
      delivered = true;
    } catch (e) {
      error = `Delivery failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  const saved = await rt.prisma.scheduledJobRun.update({
    where: { id: run.id },
    data: { status, output, error, delivered, aiRunId, finishedAt: new Date() },
  });
  await rt.prisma.scheduledJob
    .update({ where: { id: job.id }, data: { lastStatus: status, lastError: status === 'ERROR' ? error : null } })
    .catch(() => {});
  return saved;
}

/** Start the Organiser and the independent PostgreSQL poll for approved call reminders. */
export async function startOrganiser(options: Runtime & { redisUrl?: string }) {
  runtime = { prisma: options.prisma, engine: options.engine, deliver: options.deliver };
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  const poll = () => {
    pending = deliverDueReceptionFollowUps(options.prisma)
      .then(() => {})
      .catch(() => console.warn('[organiser] call follow-up poll failed'))
      .finally(() => {
        if (!stopped) timer = setTimeout(poll, 5_000).unref();
      });
  };
  poll();
  const redisUrl = options.redisUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  try {
    await startScheduler({
      redisUrl,
      process: fireScheduled,
      activeJobs: () =>
        options.prisma.scheduledJob.findMany({
          where: { status: 'ACTIVE', receptionFollowUpKey: null },
        }),
    });
  } catch (error) {
    console.warn('[organiser] scheduler failed to start', error instanceof Error ? error.message : error);
  }
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await Promise.all([pending, stopScheduler()]);
  };
}
