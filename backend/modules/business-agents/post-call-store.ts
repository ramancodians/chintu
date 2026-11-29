import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chintuLanguages, type ChintuLanguage } from '../../../shared/locales';
import { aiModelLevels, type AiModelLevel } from '../../config/ai-models';
import { businessHermesProfileVersion } from '../../config/business-agents';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import { resolveAiModelLevel } from '../ai/model-access';
import {
  BUSINESS_RECEPTION_RECORDING_ROOT,
  readFinalizedReceptionRecording,
} from '../calling/reception-recording';
import { McpDomainError } from '../mcp/contracts';
import {
  businessReceptionCallBindingHash,
  verifyBusinessReceptionCallBinding,
  verifyBusinessReceptionFormOwner,
} from './reception-form-store';
import type { BusinessReceptionRoute } from './reception-route';
import type { BusinessAgentUseFence } from './runtime-demand';

export const businessReceptionCallProvider = 'business-reception';

type Tx = Prisma.TransactionClient;
type CallDb = Pick<PrismaClient, '$transaction'>;
type RecordingOwner = { businessId: string; ownerUserId: string };
type BoundCall = { route: BusinessReceptionRoute; use: BusinessAgentUseFence };
type PostCall = Prisma.BusinessReceptionPostCallGetPayload<object>;
type CallHandleInput = BoundCall & { handle: BusinessReceptionCallHandle };

export interface BusinessReceptionCallHandle {
  callId: string;
  businessId: string;
  useId: string;
  recordingId: string | null;
  recordingPolicyVersion: number | null;
}

export interface BusinessReceptionRecordingArtifact {
  recordingId: string;
  fingerprint: string;
  durationMs: number;
  truncated: boolean;
}

const uuid = z.uuid();
const providerUuid = z.string().regex(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
const languageSchema = z.enum(chintuLanguages);
const modelSchema = z.enum(aiModelLevels);
const recordingSchema = z.strictObject({
  recordingId: uuid,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  durationMs: z.number().int().min(1).max(600_000),
  truncated: z.boolean(),
});
const defaultPolicy = { enabled: false, modelLevel: 'fast' as const, version: 0 };
const recordingPolicyScope = {
  enabled: true,
  modelLevel: true,
  version: true,
} as const;

function dateOrNow(date: Date | undefined) {
  return date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
}

async function configuredPolicy(tx: Tx, input: RecordingOwner) {
  const policy = await tx.businessReceptionRecordingPolicy.findUnique({
    where: { businessId: input.businessId, ownerUserId: input.ownerUserId },
    select: recordingPolicyScope,
  });
  if (!policy) return defaultPolicy;
  const model = modelSchema.safeParse(policy.modelLevel);
  return model.success ? { ...policy, modelLevel: model.data } : defaultPolicy;
}

export async function getBusinessReceptionRecordingPolicy(db: CallDb, input: RecordingOwner) {
  return db.$transaction(
    async (tx) => {
      return (await verifyBusinessReceptionFormOwner(tx, input)) ? configuredPolicy(tx, input) : null;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

async function permitsModel(db: PrismaClient, businessId: string, level: AiModelLevel) {
  try {
    await resolveAiModelLevel(db, businessId, level);
    return true;
  } catch (error) {
    if (error instanceof McpDomainError && error.code === 'FORBIDDEN') return false;
    throw error;
  }
}

/** The authenticated owner must opt the current business in independently of the reception rule. */
export async function setBusinessReceptionRecordingPolicy(
  db: PrismaClient,
  input: RecordingOwner & { enabled: boolean; modelLevel?: AiModelLevel },
) {
  const model = modelSchema.safeParse(input.modelLevel ?? 'fast');
  if (typeof input.enabled !== 'boolean' || !model.success) return null;
  if (input.enabled && !(await permitsModel(db, input.businessId, model.data))) return null;
  return db.$transaction(async (tx) => {
    if (!(await verifyBusinessReceptionFormOwner(tx, input, true))) return null;
    const where = { businessId: input.businessId };
    const existing = await tx.businessReceptionRecordingPolicy.findUnique({ where });
    if (
      existing?.ownerUserId === input.ownerUserId &&
      existing.enabled === input.enabled &&
      existing.modelLevel === model.data
    )
      return { enabled: existing.enabled, modelLevel: model.data, version: existing.version };
    const values = { ownerUserId: input.ownerUserId, enabled: input.enabled, modelLevel: model.data };
    const policy = await tx.businessReceptionRecordingPolicy.upsert({
      where,
      create: { businessId: input.businessId, ...values },
      update: { ...values, version: { increment: 1 } },
      select: recordingPolicyScope,
    });
    return { ...policy, modelLevel: model.data };
  });
}

function callHandle(row: PostCall): BusinessReceptionCallHandle {
  return {
    callId: row.callId,
    businessId: row.businessId,
    useId: row.useId,
    recordingId: row.recordingId,
    recordingPolicyVersion: row.recordingPolicyVersion,
  };
}

/** Persist native history from the verified media start, including calls without recording permission. */
export async function beginBusinessReceptionCall(
  db: CallDb,
  input: BoundCall & { callId: string; callerNumber?: string; startedAt?: Date; allowRecording?: boolean },
): Promise<BusinessReceptionCallHandle | null> {
  const signed = providerUuid.safeParse(input.callId);
  if (!signed.success) return null;
  const providerCallId = signed.data.toLowerCase();
  const requestKey = createHash('sha256').update(providerCallId).digest('hex');
  const startedAt = dateOrNow(input.startedAt);
  const remoteNumber =
    typeof input.callerNumber === 'string' ? normalizePlivoCallerNumber(input.callerNumber) : null;

  return db.$transaction(async (tx) => {
    const bindingHash = await verifyBusinessReceptionCallBinding(tx, input);
    if (!bindingHash) return null;
    const authorizedUse = await tx.businessAgentUse.findUnique({
      where: { id: input.use.id, requestKey },
      select: { id: true },
    });
    if (!authorizedUse) return null;
    const prior = await tx.businessReceptionPostCall.findUnique({ where: { useId: input.use.id } });
    if (prior) return prior.callBindingHash === bindingHash ? callHandle(prior) : null;

    const policy = await configuredPolicy(tx, input.route);
    const recordingEnabled = input.allowRecording !== false && policy.enabled;
    const callId = randomUUID();
    const roomName = `${businessReceptionCallProvider}:${providerCallId}`;
    const { count } = await tx.call.createMany({
      data: {
        id: callId,
        businessId: input.route.businessId,
        direction: 'INBOUND',
        provider: businessReceptionCallProvider,
        providerCallId,
        roomName,
        sipParticipantIdentity: roomName,
        remoteNumber,
        status: 'ANSWERED',
        startedAt,
        answeredAt: startedAt,
        createdAt: startedAt,
        eventSequence: 1,
      },
      skipDuplicates: true,
    });
    if (!count) {
      const concurrent = await tx.businessReceptionPostCall.findUnique({ where: { useId: input.use.id } });
      return concurrent?.callBindingHash === bindingHash ? callHandle(concurrent) : null;
    }
    const row = await tx.businessReceptionPostCall.create({
      data: {
        callId,
        businessId: input.route.businessId,
        useId: input.use.id,
        callBindingHash: bindingHash,
        ownerUserId: input.route.ownerUserId,
        phoneNumberId: input.route.phoneNumberId,
        profileName: input.route.profileName,
        generation: input.route.generation,
        receptionPolicyVersion: input.route.policyVersion,
        recordingPolicyVersion: recordingEnabled ? policy.version : null,
        modelLevel: policy.modelLevel,
        consentStatus: recordingEnabled ? 'PENDING' : 'NOT_REQUESTED',
        recordingId: recordingEnabled ? randomUUID() : null,
        createdAt: startedAt,
      },
    });
    await tx.callEvent.create({
      data: {
        callId,
        providerEventId: `${roomName}:answered`,
        type: 'call.answered',
        occurredAt: startedAt,
      },
    });
    return callHandle(row);
  });
}

// Historical authorized reads are independent of routine policy and number changes.
const originalTenantScope = Prisma.sql`
  EXISTS (
    SELECT 1
    FROM "Business" business
    JOIN "User" owner ON owner."id" = business."userId" AND owner."isVerified"
    JOIN "BusinessAgent" agent ON agent."businessId" = business."id"
      AND agent."ownerUserId" = post."ownerUserId"
      AND agent."profileName" = post."profileName" AND agent."profileVersion" = ${businessHermesProfileVersion}
      AND agent."generation" = post."generation"
    WHERE business."id" = post."businessId" AND business."userId" = post."ownerUserId"
      AND business."onboardedAt" IS NOT NULL
  )
`;

// New capture or inference additionally requires the original authorized policy and rental.
const currentRecordingScope = Prisma.sql`
  ${originalTenantScope}
  AND EXISTS (
    SELECT 1
    FROM "BusinessPhoneNumber" rental
    JOIN "ReceptionRule" rule ON rule."businessId" = rental."businessId" AND rule."enabled"
      AND rule."updatedBy" = post."ownerUserId" AND rule."version" = post."receptionPolicyVersion"
    JOIN "BusinessReceptionRecordingPolicy" policy ON policy."businessId" = rental."businessId" AND policy."enabled"
      AND policy."ownerUserId" = post."ownerUserId"
      AND policy."version" = post."recordingPolicyVersion" AND policy."modelLevel" = post."modelLevel"
    WHERE rental."businessId" = post."businessId"
      AND rental."id" = post."phoneNumberId" AND rental."status" = 'ACTIVE' AND rental."provider" = 'plivo'
  )
`;

async function hasCurrentRecordingScope(tx: Tx, row: Pick<PostCall, 'businessId' | 'callId'>) {
  const [allowed] = await tx.$queryRaw<Array<{ callId: string }>>`
    SELECT post."callId" FROM "BusinessReceptionPostCall" post
    WHERE post."callId" = ${row.callId} AND post."businessId" = ${row.businessId}
      AND ${currentRecordingScope}
  `;
  return Boolean(allowed);
}

async function lockCall(tx: Tx, input: CallHandleInput) {
  const { handle, route, use } = input;
  if (
    handle.useId !== use.id ||
    handle.businessId !== route.businessId ||
    handle.businessId !== use.businessId
  ) {
    return null;
  }
  const bindingHash = businessReceptionCallBindingHash(input);
  const [locked] = await tx.$queryRaw<Array<{ callId: string }>>`
    SELECT post."callId"
    FROM "BusinessReceptionPostCall" post
    JOIN "Call" call ON call."id" = post."callId" AND call."businessId" = post."businessId"
      AND call."provider" = ${businessReceptionCallProvider} AND call."direction" = 'INBOUND'
    WHERE post."callId" = ${handle.callId} AND post."businessId" = ${handle.businessId}
      AND post."useId" = ${handle.useId} AND post."callBindingHash" = ${bindingHash}
    FOR UPDATE OF post, call
  `;
  if (!locked) return null;
  const row = await tx.businessReceptionPostCall.findUnique({
    where: { callId: locked.callId },
    include: { call: true },
  });
  return row &&
    row.recordingId === handle.recordingId &&
    row.recordingPolicyVersion === handle.recordingPolicyVersion
    ? row
    : null;
}

async function appendLifecycleEvent(tx: Tx, callId: string, type: string, occurredAt: Date) {
  await tx.callEvent.create({
    data: { callId, type, occurredAt, providerEventId: `${businessReceptionCallProvider}:${callId}:${type}` },
  });
}

/** Affirmative consent is a live permission. A late opt-out only removes authority and stored output. */
export async function setBusinessReceptionRecordingConsent(
  db: CallDb,
  input: CallHandleInput & { decision: 'accepted' | 'declined'; language?: ChintuLanguage },
) {
  if (input.decision !== 'accepted' && input.decision !== 'declined') return false;
  const language = input.language === undefined ? null : languageSchema.safeParse(input.language);
  if (input.decision === 'accepted' && language && !language.success) return false;
  return db.$transaction(async (tx) => {
    if (input.decision === 'accepted' && !(await verifyBusinessReceptionCallBinding(tx, input))) return false;
    const row = await lockCall(tx, input);
    if (!row?.recordingId || row.consentStatus === 'NOT_REQUESTED') return false;
    if (input.decision === 'accepted') {
      if (
        row.call.status !== 'ANSWERED' ||
        row.consentStatus === 'DECLINED' ||
        !(await hasCurrentRecordingScope(tx, row))
      ) {
        return false;
      }
      if (row.consentStatus === 'ACCEPTED') return row.captureStatus === 'CAPTURING';
    } else if (row.consentStatus === 'DECLINED') return true;

    const accepted = input.decision === 'accepted';
    const now = new Date();
    await tx.businessReceptionPostCall.update({
      where: { callId: row.callId },
      data: accepted
        ? {
            consentStatus: 'ACCEPTED',
            consentAt: now,
            captureStatus: 'CAPTURING',
            language: language?.data ?? null,
          }
        : {
            consentStatus: 'DECLINED',
            consentAt: now,
            captureStatus: 'NONE',
            recordingFingerprint: null,
            recordingDurationMs: null,
            recordingTruncated: false,
            jobStatus: 'NONE',
            nextAttemptAt: null,
            jobLeaseToken: null,
            jobLeaseExpiresAt: null,
            receiptId: null,
            receipt: Prisma.DbNull,
          },
    });
    await tx.call.update({ where: { id: row.callId }, data: { eventSequence: { increment: 1 } } });
    await appendLifecycleEvent(
      tx,
      row.callId,
      accepted ? 'recording.consent_accepted' : 'recording.consent_declined',
      now,
    );
    return true;
  });
}

const terminal = {
  remote: { status: 'COMPLETED', endedBy: 'REMOTE', disconnectReason: 'REMOTE_HANGUP' },
  timeout: { status: 'COMPLETED', endedBy: 'SYSTEM', disconnectReason: 'LOCAL_HANGUP' },
  failed: { status: 'FAILED', endedBy: 'SYSTEM', disconnectReason: 'UNKNOWN' },
  shutdown: { status: 'FAILED', endedBy: 'SYSTEM', disconnectReason: 'LOCAL_HANGUP' },
} as const;

/** Persist hangup even when recording is disabled, rejected, missing, or no longer authorized. */
export async function finishBusinessReceptionCall(
  db: CallDb,
  input: CallHandleInput & {
    reason: keyof typeof terminal;
    completedAt?: Date;
    artifact?: BusinessReceptionRecordingArtifact;
  },
): Promise<{ recordingAccepted: boolean } | null> {
  if (!Object.hasOwn(terminal, input.reason)) return null;
  const marker = terminal[input.reason];
  const artifact = recordingSchema.safeParse(input.artifact);
  return db.$transaction(async (tx) => {
    const active = artifact.success ? await verifyBusinessReceptionCallBinding(tx, input) : null;
    const row = await lockCall(tx, input);
    if (!row) return null;
    if (row.call.status === 'COMPLETED' || row.call.status === 'FAILED') {
      return {
        recordingAccepted:
          artifact.success &&
          row.consentStatus === 'ACCEPTED' &&
          row.captureStatus === 'RECORDED' &&
          row.recordingId === artifact.data.recordingId &&
          row.recordingFingerprint === artifact.data.fingerprint,
      };
    }
    if (row.call.status !== 'ANSWERED' || !row.call.startedAt) return null;
    const completedAt = new Date(
      Math.max(dateOrNow(input.completedAt).getTime(), row.call.startedAt.getTime()),
    );
    const recording =
      active &&
      artifact.success &&
      row.consentStatus === 'ACCEPTED' &&
      row.captureStatus === 'CAPTURING' &&
      artifact.data.recordingId === row.recordingId &&
      (await hasCurrentRecordingScope(tx, row))
        ? artifact.data
        : null;
    await tx.businessReceptionPostCall.update({
      where: { callId: row.callId },
      data: recording
        ? {
            captureStatus: 'RECORDED',
            recordingFingerprint: recording.fingerprint,
            recordingDurationMs: recording.durationMs,
            recordingTruncated: recording.truncated,
            jobStatus: 'PENDING',
            nextAttemptAt: completedAt,
          }
        : {
            captureStatus: row.consentStatus === 'ACCEPTED' ? 'UNAVAILABLE' : 'NONE',
          },
    });
    await tx.call.update({
      where: { id: row.callId },
      data: {
        ...marker,
        completedAt,
        durationSeconds: Math.floor((completedAt.getTime() - row.call.startedAt.getTime()) / 1_000),
        eventSequence: { increment: 1 },
      },
    });
    await appendLifecycleEvent(
      tx,
      row.callId,
      marker.status === 'COMPLETED' ? 'call.completed' : 'call.failed',
      completedAt,
    );
    return { recordingAccepted: recording !== null };
  });
}

const receiptSchema = z
  .strictObject({
    transcript: z.string().min(0).max(12_000),
    summary: z.string().trim().min(1).max(2_500).nullable(),
    outcome: z.string().trim().min(1).max(750).nullable(),
    follow_ups: z.array(z.string().trim().min(1).max(600)).max(12),
    truncated: z.boolean(),
  })
  .refine(
    (receipt) =>
      (receipt.transcript.trim().length > 0 && receipt.summary !== null) ||
      (receipt.transcript === '' &&
        receipt.summary === null &&
        receipt.outcome === null &&
        receipt.follow_ups.length === 0),
  );

export type BusinessReceptionPostCallResult = z.input<typeof receiptSchema>;

export interface BusinessReceptionPostCallLease {
  callId: string;
  businessId: string;
  recordingId: string;
  ownerUserId: string;
  generation: number;
  modelLevel: AiModelLevel;
  leaseToken: string;
  leaseExpiresAt: Date;
}

const maxJobAttempts = 3;
const defaultLeaseMs = 150_000;
const defaultRetryDelayMs = 30_000;
const completedRecording = Prisma.sql`
  post."consentStatus" = 'ACCEPTED' AND post."captureStatus" = 'RECORDED'
  AND post."recordingId" IS NOT NULL AND post."recordingFingerprint" IS NOT NULL
  AND post."recordingDurationMs" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "Call" verified_call WHERE verified_call."id" = post."callId"
      AND verified_call."businessId" = post."businessId"
      AND verified_call."provider" = ${businessReceptionCallProvider}
      AND verified_call."direction" = 'INBOUND' AND verified_call."status" IN ('COMPLETED', 'FAILED')
  )
`;
const eligibleRecording = Prisma.sql`${completedRecording} AND ${currentRecordingScope}`;
const historicalRecording = Prisma.sql`${completedRecording} AND ${originalTenantScope}`;

function validDelay(ms: number) {
  if (!Number.isInteger(ms) || ms < 1_000 || ms > 600_000) {
    throw new RangeError('Post-call lease and retry delays must be between 1 and 600 seconds.');
  }
  return ms;
}

async function expireExhaustedJobs(tx: Tx) {
  await tx.$executeRaw`
    UPDATE "BusinessReceptionPostCall" post
    SET "jobStatus" = 'FAILED', "jobLeaseToken" = NULL, "jobLeaseExpiresAt" = NULL, "nextAttemptAt" = NULL,
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE post."callId" IN (
      SELECT "callId" FROM "BusinessReceptionPostCall"
      WHERE "jobStatus" = 'PROCESSING' AND "jobAttempts" >= ${maxJobAttempts}
        AND "jobLeaseExpiresAt" <= clock_timestamp() AT TIME ZONE 'UTC'
      ORDER BY "jobLeaseExpiresAt", "callId"
      LIMIT 32
      FOR UPDATE SKIP LOCKED
    )
  `;
}

/** Take one lease for an eligible recording. An abandoned attempt can be reclaimed only within the cap. */
export async function claimBusinessReceptionPostCallJob(db: CallDb, { leaseMs = defaultLeaseMs } = {}) {
  const delay = validDelay(leaseMs);
  const token = randomUUID();
  return db.$transaction(async (tx) => {
    await expireExhaustedJobs(tx);
    const [lease] = await tx.$queryRaw<BusinessReceptionPostCallLease[]>`
      WITH next_job AS (
        SELECT post."callId"
        FROM "BusinessReceptionPostCall" post
        WHERE post."jobAttempts" < ${maxJobAttempts}
          AND (
            (post."jobStatus" = 'PENDING' AND post."nextAttemptAt" <= clock_timestamp() AT TIME ZONE 'UTC')
            OR (post."jobStatus" = 'PROCESSING' AND post."jobLeaseExpiresAt" <= clock_timestamp() AT TIME ZONE 'UTC')
          )
          AND ${eligibleRecording}
        ORDER BY COALESCE(post."nextAttemptAt", post."jobLeaseExpiresAt"), post."callId"
        LIMIT 1
        FOR UPDATE OF post SKIP LOCKED
      )
      UPDATE "BusinessReceptionPostCall" post
      SET "jobStatus" = 'PROCESSING', "jobAttempts" = post."jobAttempts" + 1, "nextAttemptAt" = NULL,
          "jobLeaseToken" = ${token},
          "jobLeaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + ${delay} * INTERVAL '1 millisecond',
          "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
      FROM next_job
      WHERE post."callId" = next_job."callId"
      RETURNING post."callId", post."businessId", post."recordingId", post."ownerUserId",
        post."generation", post."modelLevel", post."jobLeaseToken" AS "leaseToken",
        post."jobLeaseExpiresAt" AS "leaseExpiresAt"
    `;
    return lease ?? null;
  });
}

function jobFence(lease: BusinessReceptionPostCallLease) {
  return Prisma.sql`
    post."callId" = ${lease.callId}
    AND post."businessId" = ${lease.businessId}
    AND post."recordingId" = ${lease.recordingId}
    AND post."ownerUserId" = ${lease.ownerUserId}
    AND post."generation" = ${lease.generation}
    AND post."modelLevel" = ${lease.modelLevel}
    AND post."jobLeaseToken" = ${lease.leaseToken}
  `;
}

const runningJob = Prisma.sql`post."jobStatus" = 'PROCESSING' AND post."jobLeaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'`;

/** Verify every eligible provider request against the current owner, recording, lease and model entitlement. */
export async function authorizeBusinessReceptionPostCallJob(
  db: PrismaClient,
  lease: BusinessReceptionPostCallLease,
) {
  if (
    !modelSchema.safeParse(lease.modelLevel).success ||
    !(await permitsModel(db, lease.businessId, lease.modelLevel))
  ) {
    return null;
  }
  const [authorized] = await db.$queryRaw<
    Array<{ recordingId: string; fingerprint: string; language: string | null }>
  >`
    SELECT post."recordingId", post."recordingFingerprint" AS "fingerprint", post."language"
    FROM "BusinessReceptionPostCall" post
    WHERE ${jobFence(lease)} AND ${runningJob} AND ${eligibleRecording}
  `;
  if (!authorized) return null;
  const language = languageSchema.safeParse(authorized.language);
  return { ...authorized, language: language.success ? language.data : null, modelLevel: lease.modelLevel };
}

async function lockPostCallJob(tx: Tx, lease: BusinessReceptionPostCallLease) {
  const [row] = await tx.$queryRaw<Array<{ callId: string }>>`
    SELECT post."callId" FROM "BusinessReceptionPostCall" post WHERE ${jobFence(lease)} FOR UPDATE OF post
  `;
  return row ?? null;
}

/** Commit one private receipt. A replay from the same winning lease returns the same receipt ID. */
export async function finishBusinessReceptionPostCallJob(
  db: CallDb,
  lease: BusinessReceptionPostCallLease,
  result: BusinessReceptionPostCallResult,
): Promise<{ receiptId: string } | null> {
  const receipt = receiptSchema.safeParse(result);
  if (!receipt.success) return null;
  return db.$transaction(async (tx) => {
    if (!(await verifyBusinessReceptionFormOwner(tx, lease, true)) || !(await lockPostCallJob(tx, lease))) {
      return null;
    }
    const [current] = await tx.$queryRaw<
      Array<{ jobStatus: PostCall['jobStatus']; receiptId: string | null }>
    >`
      SELECT post."jobStatus", post."receiptId"
      FROM "BusinessReceptionPostCall" post
      WHERE ${jobFence(lease)} AND ${eligibleRecording}
        AND ((${runningJob}) OR post."jobStatus" = 'COMPLETE')
    `;
    if (!current) return null;
    if (current.jobStatus === 'COMPLETE') return current.receiptId ? { receiptId: current.receiptId } : null;
    const receiptId = randomUUID();
    await tx.businessReceptionPostCall.update({
      where: { callId: lease.callId },
      data: { jobStatus: 'COMPLETE', receiptId, receipt: receipt.data, jobLeaseExpiresAt: null },
    });
    return { receiptId };
  });
}

/** Release a failed attempt for retry, or close it permanently when stale, terminal, or exhausted. */
export async function retryBusinessReceptionPostCallJob(
  db: CallDb,
  lease: BusinessReceptionPostCallLease,
  { retryDelayMs = defaultRetryDelayMs, terminal = false } = {},
) {
  const delay = validDelay(retryDelayMs);
  return db.$transaction(async (tx) => {
    if (!(await lockPostCallJob(tx, lease))) return false;
    const [row] = await tx.$queryRaw<Array<{ retryable: boolean; now: Date }>>`
      SELECT (post."jobAttempts" < ${maxJobAttempts} AND ${eligibleRecording}) AS "retryable",
          clock_timestamp() AT TIME ZONE 'UTC' AS "now"
      FROM "BusinessReceptionPostCall" post
      WHERE ${jobFence(lease)} AND ${runningJob}
    `;
    if (!row) return false;
    const retry = !terminal && row.retryable;
    await tx.businessReceptionPostCall.update({
      where: { callId: lease.callId },
      data: {
        jobStatus: retry ? 'PENDING' : 'FAILED',
        nextAttemptAt: retry ? new Date(row.now.getTime() + delay) : null,
        jobLeaseToken: null,
        jobLeaseExpiresAt: null,
      },
    });
    return true;
  });
}

/** The caller authorizes access to the explicit business before reading this private call report. */
export async function readBusinessReceptionPostCall(
  db: CallDb,
  input: { businessId: string; callId: string },
) {
  return db.$transaction(
    async (tx) => {
      const row = await tx.businessReceptionPostCall.findUnique({
        where: { callId: input.callId, businessId: input.businessId },
      });
      if (!row) return null;
      const [authorized] = await tx.$queryRaw<Array<{ callId: string }>>`
      SELECT post."callId" FROM "BusinessReceptionPostCall" post
      WHERE post."callId" = ${row.callId} AND post."businessId" = ${row.businessId} AND ${historicalRecording}
    `;
      const artifact = authorized
        ? recordingSchema.safeParse({
            recordingId: row.recordingId,
            fingerprint: row.recordingFingerprint,
            durationMs: row.recordingDurationMs,
            truncated: row.recordingTruncated,
          })
        : null;
      const receipt =
        artifact?.success && row.jobStatus === 'COMPLETE' && row.receiptId
          ? receiptSchema.safeParse(row.receipt)
          : null;
      return {
        callId: row.callId,
        consentStatus: row.consentStatus,
        captureStatus: row.captureStatus,
        jobStatus: row.jobStatus,
        recording: artifact?.success ? artifact.data : null,
        receipt:
          receipt?.success && row.receiptId
            ? { receiptId: row.receiptId, ...receipt.data, source: 'openrouter' as const }
            : null,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

type ReceptionFollowUpSource = RecordingOwner & {
  callId: string;
  summaryReceiptId: string;
  followUpIndex: number;
};

/** Read one current item without copying caller text into an operation or scheduled task. */
export async function readAuthorizedReceptionFollowUp(
  db: PrismaClient | Tx,
  input: ReceptionFollowUpSource,
  directory = BUSINESS_RECEPTION_RECORDING_ROOT,
): Promise<{ text: string; fingerprint: string } | null> {
  if (
    !uuid.safeParse(input.summaryReceiptId).success ||
    !Number.isInteger(input.followUpIndex) ||
    input.followUpIndex < 0 ||
    input.followUpIndex > 11
  ) {
    return null;
  }
  async function read(tx: Tx) {
    if (!(await verifyBusinessReceptionFormOwner(tx, input, true))) return null;
    const [row] = await tx.$queryRaw<
      Array<{
        recordingId: string;
        recordingFingerprint: string;
        receipt: Prisma.JsonValue;
      }>
    >`
      SELECT post."recordingId", post."recordingFingerprint", post."receipt"
      FROM "BusinessReceptionPostCall" post
      WHERE post."callId" = ${input.callId} AND post."businessId" = ${input.businessId}
        AND post."ownerUserId" = ${input.ownerUserId}
        AND post."jobStatus" = 'COMPLETE' AND post."receiptId" = ${input.summaryReceiptId}
        AND ${historicalRecording}
      FOR SHARE OF post
    `;
    if (!row) return null;
    const receipt = receiptSchema.safeParse(row.receipt);
    const text = receipt.success ? receipt.data.follow_ups[input.followUpIndex] : undefined;
    if (!text) return null;
    const audio = await readFinalizedReceptionRecording(row.recordingId, directory);
    if (
      !audio ||
      createHash('sha256').update(audio.wav).digest('hex') !== row.recordingFingerprint ||
      !(await audio.isCurrent())
    ) {
      return null;
    }
    return {
      text,
      fingerprint: createHash('sha256')
        .update(JSON.stringify([row.recordingFingerprint, input.summaryReceiptId, input.followUpIndex, text]))
        .digest('hex'),
    };
  }

  return '$transaction' in db ? db.$transaction(read) : read(db);
}
