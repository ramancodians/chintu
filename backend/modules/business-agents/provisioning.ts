import { randomUUID } from 'node:crypto';
import {
  businessHermesProfile,
  businessHermesProfileVersion,
  managedBusinessAgentDemandWindowMs,
} from '../../config/business-agents';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';

const defaultLeaseMs = 120_000;
const defaultRetryDelayMs = 30_000;
const maxDelayMs = 600_000;

type ProvisioningDb = Pick<Prisma.TransactionClient, '$queryRaw'>;

export interface BusinessAgentLease {
  businessId: string;
  ownerUserId: string;
  profileName: string;
  profileVersion: number;
  generation: number;
  leaseToken: string;
  leaseExpiresAt: Date;
}

interface BusinessAgentClaimOptions {
  leaseMs?: number;
  profile?: { profileName: string; generation: number };
}

function validDelay(ms: number) {
  if (!Number.isInteger(ms) || ms < 1_000 || ms > maxDelayMs) {
    throw new RangeError('Business agent lease and retry delays must be between 1 and 600 seconds.');
  }
  return ms;
}

/**
 * Queue a profile only for a verified, onboarded business and its current owner. Run in the
 * caller's transaction so a failed claim or incomplete onboarding cannot leave a queued agent.
 */
export async function queueBusinessAgent(
  tx: Prisma.TransactionClient,
  businessId: string,
  ownerUserId: string,
) {
  const [business] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT b."id"
    FROM "Business" b
    JOIN "User" u ON u."id" = b."userId"
    WHERE b."id" = ${businessId}
      AND b."userId" = ${ownerUserId}
      AND b."onboardedAt" IS NOT NULL
      AND u."isVerified"
    FOR UPDATE OF b
  `;
  if (!business) return null;

  const profile = businessHermesProfile(business.id);
  await tx.businessAgent.createMany({
    data: {
      businessId: business.id,
      ownerUserId,
      profileName: profile.name,
      profileVersion: businessHermesProfileVersion,
    },
    skipDuplicates: true,
  });
  await tx.businessAgent.updateMany({
    where: {
      businessId: business.id,
      profileVersion: { lte: businessHermesProfileVersion },
      OR: [{ ownerUserId: { not: ownerUserId } }, { profileVersion: { lt: businessHermesProfileVersion } }],
    },
    data: {
      ownerUserId,
      profileVersion: businessHermesProfileVersion,
      generation: { increment: 1 },
      status: 'QUEUED',
      leaseToken: null,
      leaseExpiresAt: null,
      retryAt: null,
      readyAt: null,
      lastRequestedAt: null,
    },
  });
  return tx.businessAgent.findFirst({
    where: { businessId: business.id, ownerUserId, profileVersion: businessHermesProfileVersion },
  });
}

/** Claim the oldest eligible work item. Expired leases and due failures get a new fence. */
export function claimBusinessAgent(
  db: ProvisioningDb,
  { leaseMs = defaultLeaseMs, profile }: BusinessAgentClaimOptions = {},
) {
  const profileFilter = profile
    ? Prisma.sql`AND agent."profileName" = ${profile.profileName} AND agent."generation" = ${profile.generation}`
    : Prisma.empty;
  return claimNextAgent(db, nextEligibleAgent(profileFilter, Prisma.sql`agent."updatedAt"`), leaseMs);
}

function nextEligibleAgent(filter: Prisma.Sql, order: Prisma.Sql) {
  return Prisma.sql`
    SELECT agent."businessId"
    FROM "BusinessAgent" agent
    JOIN "Business" business ON business."id" = agent."businessId"
      AND business."userId" = agent."ownerUserId" AND business."onboardedAt" IS NOT NULL
    JOIN "User" owner ON owner."id" = business."userId" AND owner."isVerified"
    WHERE agent."profileVersion" = ${businessHermesProfileVersion}
      ${filter}
      AND (
        agent."status" = 'QUEUED'
        OR (agent."status" = 'STARTING' AND agent."leaseExpiresAt" <= statement_timestamp() AT TIME ZONE 'UTC')
        OR (agent."status" = 'FAILED' AND agent."retryAt" <= statement_timestamp() AT TIME ZONE 'UTC')
      )
    ORDER BY ${order}, agent."businessId"
    LIMIT 1
    FOR UPDATE OF agent SKIP LOCKED
  `;
}

async function claimNextAgent(db: ProvisioningDb, selection: Prisma.Sql, leaseMs = defaultLeaseMs) {
  const expiresInMs = validDelay(leaseMs);
  const leaseToken = randomUUID();
  const [lease] = await db.$queryRaw<BusinessAgentLease[]>`
    WITH next_agent AS (${selection})
    UPDATE "BusinessAgent" agent
    SET "status" = 'STARTING',
        "leaseToken" = ${leaseToken},
        "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + ${expiresInMs} * INTERVAL '1 millisecond',
        "retryAt" = NULL,
        "readyAt" = NULL,
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    FROM next_agent
    WHERE agent."businessId" = next_agent."businessId"
    RETURNING agent."businessId", agent."ownerUserId", agent."profileName", agent."profileVersion",
              agent."generation", agent."leaseToken", agent."leaseExpiresAt"
  `;
  return lease ?? null;
}

const nextDemandedAgent = nextEligibleAgent(
  Prisma.sql`AND agent."lastRequestedAt" >= (statement_timestamp() AT TIME ZONE 'UTC')
    - ${managedBusinessAgentDemandWindowMs} * INTERVAL '1 millisecond'`,
  Prisma.sql`agent."lastRequestedAt"`,
);

const hasLiveUse = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "BusinessAgentUse" reservation
    WHERE reservation."businessId" = agent."businessId"
      AND reservation."generation" = agent."generation"
      AND reservation."runtimeLeaseToken" = agent."leaseToken"
      AND reservation."status" IN ('RESERVED', 'ACTIVE')
      AND reservation."expiresAt" > statement_timestamp() AT TIME ZONE 'UTC'
  )
`;

/** Claim recent managed demand. With a full pool, fence one idle local runtime in the same transaction. */
export async function claimManagedBusinessAgent(
  db: Pick<PrismaClient, '$queryRaw' | '$transaction'>,
  evictionCandidates?: readonly BusinessAgentLease[],
): Promise<{ lease: BusinessAgentLease; victim?: BusinessAgentLease } | null> {
  if (evictionCandidates === undefined) {
    const lease = await claimNextAgent(db, nextDemandedAgent);
    return lease ? { lease } : null;
  }
  if (!evictionCandidates.length) return null;

  return db.$transaction(
    async (tx) => {
      const [candidate] = await tx.$queryRaw<{ businessId: string }[]>`${nextDemandedAgent}`;
      if (!candidate) return null;
      const localLeases = Prisma.join(
        evictionCandidates.map(
          (lease) => Prisma.sql`(agent."businessId" = ${lease.businessId}
          AND ${businessAgentFence(lease)})`,
        ),
        ' OR ',
      );
      const [idle] = await tx.$queryRaw<{ businessId: string }[]>`
        SELECT agent."businessId"
        FROM "BusinessAgent" agent
        WHERE (${localLeases}) AND agent."status" = 'READY'
          AND agent."readyAt" <= (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '120 seconds'
          AND (agent."lastRequestedAt" IS NULL
            OR agent."lastRequestedAt" <= (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '60 seconds')
          AND NOT ${hasLiveUse}
        ORDER BY agent."lastRequestedAt" NULLS FIRST, agent."readyAt", agent."businessId"
        LIMIT 1
        FOR UPDATE OF agent SKIP LOCKED
      `;
      const victim = idle && evictionCandidates.find((lease) => lease.businessId === idle.businessId);
      // Admissions take the same parent row lock. Recheck in a new READ COMMITTED
      // statement so a reservation committed during victim selection is visible.
      if (!victim || !(await clearReadyFence(tx, victim, true))) return null;
      const lease = await claimNextAgent(
        tx,
        Prisma.sql`SELECT ${candidate.businessId}::text AS "businessId"`,
      );
      if (!lease) throw new Error('Locked business agent candidate disappeared');
      return { lease, victim };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

/** Complete a current lease. A replay of the winning lease preserves the original ready time. */
export function completeBusinessAgent(db: ProvisioningDb, lease: BusinessAgentLease) {
  return finishBusinessAgent(db, lease, 'READY', 0);
}

/** Release a current lease and make it eligible for a fresh claim after the retry delay. */
export function failBusinessAgent(
  db: ProvisioningDb,
  lease: BusinessAgentLease,
  { retryDelayMs = defaultRetryDelayMs } = {},
) {
  return finishBusinessAgent(db, lease, 'FAILED', validDelay(retryDelayMs));
}

/** Check that the running process still holds the exact fence recorded at readiness. */
export async function isReadyBusinessAgent(db: ProvisioningDb, lease: BusinessAgentLease) {
  if (lease.profileVersion !== businessHermesProfileVersion) return false;
  const [result] = await db.$queryRaw<Array<{ businessId: string }>>`
    ${lockedBusinessAgent(lease)}
    SELECT "businessId"
    FROM locked_agent
    WHERE "status" = 'READY' AND "readyAt" IS NOT NULL
  `;
  return Boolean(result);
}

/**
 * Clear the stopped runtime's stored fence even if the owner has lost verification.
 * This only disables that runtime. A new claim still requires the current verified owner.
 */
export function requeueReadyBusinessAgent(db: ProvisioningDb, lease: BusinessAgentLease) {
  return clearReadyFence(db, lease, false);
}

async function clearReadyFence(db: ProvisioningDb, lease: BusinessAgentLease, idleEviction: boolean) {
  const clearDemand = idleEviction ? Prisma.sql`"lastRequestedAt" = NULL,` : Prisma.empty;
  const idle = idleEviction ? Prisma.sql`AND NOT ${hasLiveUse}` : Prisma.empty;
  const [result] = await db.$queryRaw<Array<{ businessId: string }>>`
    UPDATE "BusinessAgent" agent
    SET "status" = 'QUEUED',
        "leaseToken" = NULL,
        "leaseExpiresAt" = NULL,
        "retryAt" = NULL,
        "readyAt" = NULL,
        ${clearDemand}
        "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
    WHERE agent."businessId" = ${lease.businessId}
      AND ${businessAgentFence(lease)}
      AND agent."status" = 'READY'
      ${idle}
    RETURNING agent."businessId"
  `;
  return Boolean(result);
}

function businessAgentFence(lease: BusinessAgentLease) {
  return Prisma.sql`
    agent."ownerUserId" = ${lease.ownerUserId}
    AND agent."profileName" = ${lease.profileName}
    AND agent."profileVersion" = ${lease.profileVersion}
    AND agent."generation" = ${lease.generation}
    AND agent."leaseToken" = ${lease.leaseToken}
  `;
}

// Acquire the owner, business and agent locks in onboarding order.
function lockedBusinessAgent(lease: BusinessAgentLease) {
  return Prisma.sql`
    WITH verified_owner AS MATERIALIZED (
      SELECT "id"
      FROM "User"
      WHERE "id" = ${lease.ownerUserId} AND "isVerified"
      FOR SHARE
    ), owned_business AS MATERIALIZED (
      SELECT business."id"
      FROM "Business" business
      JOIN verified_owner ON verified_owner."id" = business."userId"
      WHERE business."id" = ${lease.businessId}
        AND business."onboardedAt" IS NOT NULL
      FOR UPDATE OF business
    ), locked_agent AS MATERIALIZED (
      SELECT agent."businessId", agent."status", agent."leaseExpiresAt", agent."readyAt"
      FROM "BusinessAgent" agent
      JOIN owned_business ON owned_business."id" = agent."businessId"
      WHERE ${businessAgentFence(lease)}
      FOR UPDATE OF agent
    )
  `;
}

async function finishBusinessAgent(
  db: ProvisioningDb,
  lease: BusinessAgentLease,
  status: 'READY' | 'FAILED',
  retryDelayMs: number,
) {
  if (lease.profileVersion !== businessHermesProfileVersion) return false;
  const [result] = await db.$queryRaw<Array<{ businessId: string }>>`
    ${lockedBusinessAgent(lease)}
    UPDATE "BusinessAgent" agent
    SET "status" = ${status}::"BusinessAgentStatus",
        "leaseToken" = CASE WHEN ${status} = 'READY' THEN agent."leaseToken" END,
        "leaseExpiresAt" = NULL,
        "retryAt" = CASE WHEN ${status} = 'FAILED'
          THEN (clock_timestamp() AT TIME ZONE 'UTC') + ${retryDelayMs} * INTERVAL '1 millisecond' END,
        "readyAt" = CASE WHEN ${status} = 'READY'
          THEN COALESCE(agent."readyAt", clock_timestamp() AT TIME ZONE 'UTC') END,
        "updatedAt" = CASE WHEN agent."status" = 'READY'
          THEN agent."updatedAt" ELSE clock_timestamp() AT TIME ZONE 'UTC' END
    FROM locked_agent
    WHERE agent."businessId" = locked_agent."businessId"
      AND (
        (locked_agent."status" = 'STARTING' AND locked_agent."leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC')
        OR (locked_agent."status" = 'READY' AND ${status} = 'READY')
      )
    RETURNING agent."businessId"
  `;
  return Boolean(result);
}
