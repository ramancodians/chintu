import { createHash, randomUUID } from 'node:crypto';
import {
  businessHermesProfileVersion,
  managedBusinessAgentDemandWindowMs,
} from '../../config/business-agents';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';

const callReservationMs = 35_000;
const callUseMs = 610_000;
const ownerUseMs = 45_000;

type DemandDb = Pick<PrismaClient, '$transaction'>;
type UseKind = 'CALL' | 'OWNER';

export interface BusinessAgentUseFence {
  id: string;
  businessId: string;
  generation: number;
  useToken: string;
  runtimeLeaseToken: string;
}

interface AdmissionInput {
  businessId: string;
  ownerUserId: string;
  generation: number;
  requestKey: string;
  kind: UseKind;
}

type AdmissionResult =
  { status: 'waiting' | 'unavailable' | 'busy' } | { status: 'reserved'; use: BusinessAgentUseFence };

// The warm-pool worker takes the same lock before draining a ready runtime.
async function lockAgent(tx: Prisma.TransactionClient, businessId: string) {
  const [agent] = await tx.$queryRaw<Array<{ businessId: string }>>`
    SELECT "businessId" FROM "BusinessAgent" WHERE "businessId" = ${businessId} FOR UPDATE
  `;
  return Boolean(agent);
}

async function currentAgent(tx: Prisma.TransactionClient, businessId: string, generation: number) {
  const [agent] = await tx.$queryRaw<
    Array<{ ownerUserId: string; leaseToken: string | null; lastRequestedAt: Date | null; now: Date }>
  >`
    SELECT agent."ownerUserId",
           CASE WHEN agent."status" = 'READY' AND agent."readyAt" IS NOT NULL THEN agent."leaseToken" END AS "leaseToken",
           agent."lastRequestedAt",
           clock_timestamp() AT TIME ZONE 'UTC' AS "now"
    FROM "BusinessAgent" agent
    JOIN "Business" business ON business."id" = agent."businessId"
      AND business."userId" = agent."ownerUserId" AND business."onboardedAt" IS NOT NULL
    JOIN "User" owner ON owner."id" = business."userId" AND owner."isVerified"
    WHERE agent."businessId" = ${businessId}
      AND agent."generation" = ${generation}
      AND agent."profileVersion" = ${businessHermesProfileVersion}
  `;
  return agent ?? null;
}

function exactUseFilter(use: BusinessAgentUseFence) {
  const { id, businessId, generation, useToken, runtimeLeaseToken } = use;
  if (
    typeof id !== 'string' ||
    !id ||
    typeof businessId !== 'string' ||
    !businessId ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof useToken !== 'string' ||
    !useToken ||
    typeof runtimeLeaseToken !== 'string' ||
    !runtimeLeaseToken
  ) {
    return null;
  }
  return { id, businessId, generation, useToken, runtimeLeaseToken };
}

/** Record demand and take a time-bounded reservation for this exact request. */
export async function admitBusinessAgentUse(db: DemandDb, input: AdmissionInput): Promise<AdmissionResult> {
  if (typeof input.requestKey !== 'string' || !input.requestKey || input.requestKey.length > 512) {
    return { status: 'unavailable' };
  }
  const { businessId, generation, kind, ownerUserId } = input;
  const canonicalKey = kind === 'CALL' ? input.requestKey.toLowerCase() : input.requestKey;
  const requestKey = createHash('sha256').update(canonicalKey).digest('hex');

  return db.$transaction<AdmissionResult>(
    async (tx) => {
      if (!(await lockAgent(tx, businessId))) return { status: 'unavailable' };
      const agent = await currentAgent(tx, businessId, generation);
      if (!agent || agent.ownerUserId !== ownerUserId) return { status: 'unavailable' };

      const key = { kind, requestKey };
      const existing = await tx.businessAgentUse.findUnique({
        where: { kind_requestKey: key },
      });
      if (existing && (existing.businessId !== businessId || existing.generation !== generation)) {
        return { status: 'unavailable' };
      }
      const currentUse =
        agent.leaseToken &&
        existing?.runtimeLeaseToken === agent.leaseToken &&
        existing.useToken &&
        existing.expiresAt &&
        existing.expiresAt > agent.now
          ? {
              id: existing.id,
              businessId,
              generation,
              useToken: existing.useToken,
              runtimeLeaseToken: agent.leaseToken,
            }
          : null;

      if (kind === 'CALL' && existing && existing.status !== 'WAITING') {
        return existing.status === 'RESERVED' && currentUse
          ? { status: 'reserved', use: currentUse }
          : { status: 'unavailable' };
      }
      if (kind === 'CALL' && existing && agent.now.getTime() - existing.createdAt.getTime() >= callUseMs) {
        return { status: 'unavailable' };
      }
      if (existing?.status === 'ACTIVE' && currentUse) return { status: 'busy' };

      if (existing && !agent.leaseToken) {
        if (
          kind === 'OWNER' &&
          (!agent.lastRequestedAt ||
            agent.now.getTime() - agent.lastRequestedAt.getTime() >= managedBusinessAgentDemandWindowMs)
        ) {
          await tx.businessAgent.update({ where: { businessId }, data: { lastRequestedAt: agent.now } });
        }
        return { status: 'waiting' };
      }

      const reservation = agent.leaseToken
        ? {
            status: kind === 'CALL' ? ('RESERVED' as const) : ('ACTIVE' as const),
            useToken: randomUUID(),
            runtimeLeaseToken: agent.leaseToken,
            expiresAt: new Date(agent.now.getTime() + (kind === 'CALL' ? callReservationMs : ownerUseMs)),
          }
        : undefined;
      const record =
        existing && reservation
          ? await tx.businessAgentUse.update({ where: { id: existing.id }, data: reservation })
          : (
              await tx.businessAgentUse.createManyAndReturn({
                data: { businessId, generation, createdAt: agent.now, ...key, ...reservation },
                skipDuplicates: true,
              })
            )[0];
      // Another business may have claimed the global key after our read. Only the winner creates demand.
      if (!record) return { status: 'unavailable' };
      if (!existing) {
        await tx.businessAgent.update({ where: { businessId }, data: { lastRequestedAt: agent.now } });
      }
      if (!record.useToken || !record.runtimeLeaseToken) return { status: 'waiting' };
      const { id, useToken, runtimeLeaseToken } = record;
      return { status: 'reserved', use: { id, businessId, generation, useToken, runtimeLeaseToken } };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

/** Consume a call reservation once, while its exact runtime and verified tenant remain current. */
export async function activateBusinessAgentUse(db: DemandDb, use: BusinessAgentUseFence): Promise<boolean> {
  const filter = exactUseFilter(use);
  if (!filter) return false;
  return db.$transaction(
    async (tx) => {
      if (!(await lockAgent(tx, use.businessId))) return false;
      const agent = await currentAgent(tx, use.businessId, use.generation);
      if (!agent || agent.leaseToken !== use.runtimeLeaseToken) return false;
      const { count } = await tx.businessAgentUse.updateMany({
        where: { ...filter, kind: 'CALL', status: 'RESERVED', expiresAt: { gt: agent.now } },
        data: { status: 'ACTIVE', expiresAt: new Date(agent.now.getTime() + callUseMs) },
      });
      return count === 1;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

/** Release the exact use even if the runtime has retired or the owner has changed. */
export async function releaseBusinessAgentUse(db: DemandDb, use: BusinessAgentUseFence): Promise<boolean> {
  const filter = exactUseFilter(use);
  if (!filter) return false;
  return db.$transaction(
    async (tx) => {
      if (!(await lockAgent(tx, use.businessId))) return false;
      const { count } = await tx.businessAgentUse.updateMany({
        where: { ...filter, status: { in: ['RESERVED', 'ACTIVE'] } },
        data: { status: 'COMPLETED', expiresAt: null },
      });
      if (count !== 1) return false;
      await tx.businessReceptionBookingOperation.updateMany({
        where: { useId: use.id, businessId: use.businessId, status: 'PREPARED' },
        data: { status: 'CANCELLED', customerName: null },
      });
      return true;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}
