import { createHash } from 'node:crypto';
import type { Call, CallBridgeFeed, Prisma, PrismaClient } from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import { canTransition, isTerminal } from '../calling/lifecycle';
import { stableJson } from '../mcp/contracts';
import {
  CallBridgeError,
  type CallBridgeBinding,
  type CallingBridgeClient,
  type CallSnapshot,
} from './client';

const PROVIDER = 'calling-service';
const dayMs = 86_400_000;
export const historyDays = 90;
export const freshnessMs = 10 * 60_000;
const hash = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
const parseDate = (value: string | null) => (value ? new Date(value) : null);
const limited = (value: string | null, size: number) => value?.slice(0, size) ?? null;

export function sameBinding(row: CallBridgeFeed | null, origin: string, binding: CallBridgeBinding) {
  return (
    row?.sourceOrigin === origin &&
    row.externalTenantId === binding.tenant_id &&
    row.expectedPhone === binding.phone_number
  );
}

function identity(origin: string, binding: CallBridgeBinding, call: CallSnapshot) {
  return hash([origin, binding.business_id, binding.tenant_id, call.id]);
}

function snapshotFields(source: CallSnapshot) {
  return {
    fromNumber: limited(source.fromNumber, 80),
    toNumber: limited(source.toNumber, 80),
    remoteNumber: limited(source.remoteNumber, 80),
    displayName: limited(source.displayName, 160),
    status: source.status,
    providerStatus: limited(source.providerStatus, 120),
    disconnectReason: source.disconnectReason,
    disconnectCode: limited(source.disconnectCode, 80),
    endedBy: source.endedBy,
    ringingAt: parseDate(source.ringingAt),
    startedAt: parseDate(source.startedAt),
    answeredAt: parseDate(source.answeredAt),
    completedAt: isTerminal(source.status) ? parseDate(source.completedAt) : null,
    durationSeconds: isTerminal(source.status) ? source.durationSeconds : null,
  };
}

export function mergeBridgeSnapshot(current: Call, source: CallSnapshot): Prisma.CallUpdateInput {
  const next = snapshotFields(source);
  const sameTerminal = current.status === next.status && isTerminal(next.status);
  const advances = canTransition(current.status, next.status);
  return {
    status: advances ? next.status : current.status,
    fromNumber: current.fromNumber ?? next.fromNumber,
    toNumber: current.toNumber ?? next.toNumber,
    remoteNumber: current.remoteNumber ?? next.remoteNumber,
    displayName: current.displayName ?? next.displayName,
    providerStatus: advances
      ? (next.providerStatus ?? current.providerStatus)
      : (current.providerStatus ?? next.providerStatus),
    // Later provider evidence can fill missing facts, including an actual answer on a terminal call.
    ringingAt: current.ringingAt ?? next.ringingAt,
    startedAt: current.startedAt ?? next.startedAt,
    answeredAt: current.answeredAt ?? next.answeredAt,
    completedAt: current.completedAt ?? (advances || sameTerminal ? next.completedAt : null),
    durationSeconds: current.durationSeconds ?? (advances || sameTerminal ? next.durationSeconds : null),
    disconnectReason:
      (advances || sameTerminal) && (!current.disconnectReason || current.disconnectReason === 'UNKNOWN')
        ? (next.disconnectReason ?? current.disconnectReason)
        : current.disconnectReason,
    disconnectCode: current.disconnectCode ?? (advances || sameTerminal ? next.disconnectCode : null),
    endedBy: current.endedBy ?? (advances || sameTerminal ? next.endedBy : null),
  };
}

function eventTime(source: CallSnapshot) {
  return new Date(source.completedAt ?? source.answeredAt ?? source.ringingAt ?? source.updatedAt);
}

const eventKind = (source: CallSnapshot) =>
  source.status === 'COMPLETED'
    ? 'call.ended'
    : source.status === 'FAILED'
      ? 'call.failed'
      : source.status === 'ANSWERED'
        ? 'call.answered'
        : 'calling.snapshot.synced';

async function projectPage(
  prisma: PrismaClient,
  origin: string,
  binding: CallBridgeBinding,
  snapshots: CallSnapshot[],
) {
  for (const source of snapshots) {
    const destination = source.toNumber?.trim();
    const explicitNumber = destination && /^\d{8,15}$/.test(destination) ? `+${destination}` : destination;
    if (normalizePhone(explicitNumber, null)?.e164 !== binding.phone_number) continue;
    const businessId = binding.business_id;
    const digest = identity(origin, binding, source);
    const localId = `bridge_${digest}`;
    const sourceUpdatedAt = new Date(source.updatedAt);
    const providerCallId = `bridge:${digest}`;
    const providerEventId = `calling_service:${digest}:${hash(source)}`;
    await prisma.$transaction(async (tx) => {
      const feed = await tx.callBridgeFeed.findUnique({ where: { businessId } });
      if (!sameBinding(feed, origin, binding)) throw new CallBridgeError('binding_changed');
      const projection = await tx.callBridgeProjection.findUnique({ where: { callId: localId } });
      if (
        projection &&
        (projection.businessId !== businessId ||
          projection.externalTenantId !== binding.tenant_id ||
          projection.externalCallId !== source.id)
      )
        throw new CallBridgeError('projection_conflict');
      if (projection && projection.sourceUpdatedAt > sourceUpdatedAt) return;
      if (await tx.callEvent.findUnique({ where: { providerEventId }, select: { id: true } })) return;
      const local = await tx.call.findUnique({ where: { id: localId } });
      if (
        local &&
        (local.businessId !== businessId ||
          local.providerCallId !== providerCallId ||
          local.direction !== 'INBOUND')
      )
        throw new CallBridgeError('projection_conflict');
      const call = local
        ? await tx.call.update({
            where: { id: localId, businessId },
            data: { ...mergeBridgeSnapshot(local, source), eventSequence: { increment: 1 } },
          })
        : await tx.call.create({
            data: {
              id: localId,
              businessId,
              direction: 'INBOUND',
              provider: PROVIDER,
              providerCallId,
              roomName: `bridge:${digest}`,
              sipParticipantIdentity: `bridge:${digest}`,
              createdAt: new Date(source.createdAt),
              ...snapshotFields(source),
              eventSequence: 1,
            },
          });
      await tx.callBridgeProjection.upsert({
        where: { callId: localId },
        create: {
          callId: localId,
          businessId,
          externalTenantId: binding.tenant_id,
          externalCallId: source.id,
          sourceUpdatedAt,
        },
        update: { sourceUpdatedAt },
      });
      await tx.callEvent.create({
        data: {
          callId: call.id,
          providerEventId,
          type: eventKind(source),
          occurredAt: eventTime(source),
          sanitizedPayload: {
            source: PROVIDER,
            source_updated_at: source.updatedAt,
            source_status: source.status,
          },
        },
      });
    });
  }
}

function windowFrom(anchor: Date) {
  return new Date(anchor.getTime() - historyDays * dayMs);
}

async function bindOnce(prisma: PrismaClient, origin: string, binding: CallBridgeBinding) {
  return prisma.$transaction(async (tx) => {
    const business = await tx.business.findUnique({
      where: { id: binding.business_id },
      select: { id: true },
    });
    if (!business) throw new CallBridgeError('business_not_found');
    const row = await tx.callBridgeFeed.findUnique({ where: { businessId: business.id } });
    if (row) {
      if (!sameBinding(row, origin, binding)) throw new CallBridgeError('binding_changed');
      return row;
    }
    return tx.callBridgeFeed.create({
      data: {
        businessId: business.id,
        sourceOrigin: origin,
        externalTenantId: binding.tenant_id,
        expectedPhone: binding.phone_number,
      },
    });
  });
}

export async function syncCallingFeed(
  prisma: PrismaClient,
  origin: string,
  client: CallingBridgeClient,
  binding: CallBridgeBinding,
  now = new Date(),
) {
  const hasBinding = await prisma.callBridgeFeed.findUnique({
    where: { businessId: binding.business_id },
    select: { businessId: true },
  });
  if (!hasBinding) {
    const business = await prisma.business.findUnique({
      where: { id: binding.business_id },
      select: { id: true },
    });
    if (!business) throw new CallBridgeError('business_not_found');
    // Do not permanently bind a tenant or number which the upstream refuses to verify.
    await client.verifyNumber(binding);
  }
  const feed = await bindOnce(prisma, origin, binding);
  try {
    if (hasBinding) await client.verifyNumber(binding);
    const start = windowFrom(now);
    // Refresh the newest page on every tick. Continue one older page through a stable date window.
    const head = await client.listInbound(binding, { from: start, to: now });
    await projectPage(prisma, origin, binding, head.calls);
    let scanAnchor = now;
    let scanCursor = head.nextCursor;
    let coverageFrom = feed.coverageFrom;
    let coveredThrough = feed.coveredThrough;
    if (head.nextCursor && feed.scanAnchor && feed.scanCursor) {
      scanAnchor = feed.scanAnchor;
      const older = await client.listInbound(binding, {
        from: windowFrom(scanAnchor),
        to: scanAnchor,
        cursor: feed.scanCursor,
      });
      await projectPage(prisma, origin, binding, older.calls);
      scanCursor = older.nextCursor;
    }
    if (!scanCursor) {
      coverageFrom = windowFrom(scanAnchor);
      coveredThrough = scanAnchor;
    }
    await prisma.callBridgeFeed.updateMany({
      where: { businessId: feed.businessId, version: feed.version },
      data: {
        scanAnchor: scanCursor ? scanAnchor : null,
        scanCursor,
        coverageFrom,
        coveredThrough,
        lastSyncedAt: now,
        failureCode: null,
        version: { increment: 1 },
      },
    });
  } catch (error) {
    await prisma.callBridgeFeed.updateMany({
      where: { businessId: feed.businessId, version: feed.version },
      data: {
        failureCode: error instanceof CallBridgeError ? error.code : 'local_sync_unavailable',
        version: { increment: 1 },
      },
    });
    throw error;
  }
}
