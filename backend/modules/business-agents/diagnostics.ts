import {
  businessHermesProfileVersion,
  managedBusinessAgentDemandWindowMs,
} from '../../config/business-agents';
import type { BusinessAgentStatus, PrismaClient } from '../../generated/prisma/client';

type DiagnosticsDb = Pick<PrismaClient, '$queryRaw'>;

export interface BusinessAgentDiagnosticsOptions {
  /** Managed runtime slots configured by the trusted supervisor. */
  warmCapacity?: number;
  /** Live warm processes observed by the trusted supervisor. */
  warmRuntimes?: number;
}

interface DiagnosticsRow {
  observedAt: Date;
  truncated: boolean;
  sampledRows: number;
  queued: number;
  starting: number;
  ready: number;
  failed: number;
  ineligible: number;
  claimable: number;
  managedClaimable: number;
  oldestManagedDemandAt: Date | null;
  oldestClaimableAt: Date | null;
  readyWithTimestamp: number;
  expiredStarting: number;
  dueRetries: number;
  retryBackoff: number;
  incompleteReady: number;
}

const sampleLimit = 10_000;
const maxWarmRuntimes = 128;

function slotCount(value: number | undefined) {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 0 || value > maxWarmRuntimes) {
    throw new RangeError('Warm runtime counts must be between 0 and 128.');
  }
  return value;
}

/** Internal operator snapshot. Use the supervisor's live count for actual process capacity. */
export async function getBusinessAgentDiagnostics(
  prisma: DiagnosticsDb,
  { warmCapacity, warmRuntimes }: BusinessAgentDiagnosticsOptions = {},
) {
  const capacity = slotCount(warmCapacity);
  const observedRunning = slotCount(warmRuntimes);
  const [row] = await prisma.$queryRaw<DiagnosticsRow[]>`
    WITH clock AS (SELECT statement_timestamp() AT TIME ZONE 'UTC' AS now_utc),
    candidates AS MATERIALIZED (
      SELECT "businessId", "ownerUserId", "profileVersion", "status", "leaseExpiresAt",
             "retryAt", "readyAt", "updatedAt", "lastRequestedAt"
      FROM "BusinessAgent"
      ORDER BY "businessId"
      LIMIT ${sampleLimit + 1}
    ),
    sample AS (
      SELECT * FROM candidates ORDER BY "businessId" LIMIT ${sampleLimit}
    ),
    scoped AS (
      SELECT agent."status", agent."leaseExpiresAt", agent."retryAt", agent."readyAt",
             agent."updatedAt", agent."lastRequestedAt", clock.now_utc AS observed_at,
             (agent."profileVersion" = ${businessHermesProfileVersion}
              AND business."onboardedAt" IS NOT NULL AND owner."isVerified" IS TRUE) AS eligible
      FROM sample agent
      CROSS JOIN clock
      LEFT JOIN "Business" business ON business."id" = agent."businessId"
        AND business."userId" = agent."ownerUserId"
      LEFT JOIN "User" owner ON owner."id" = business."userId"
    ),
    claimability AS (
      SELECT *,
        CASE
          WHEN eligible AND "status" = 'QUEUED' THEN "updatedAt"
          WHEN eligible AND "status" = 'STARTING' AND "leaseExpiresAt" <= observed_at THEN "leaseExpiresAt"
          WHEN eligible AND "status" = 'FAILED' AND "retryAt" <= observed_at THEN "retryAt"
        END AS claimable_at
      FROM scoped
    ),
    managed AS (
      SELECT *,
        claimable_at IS NOT NULL AND "lastRequestedAt" >=
          observed_at - ${managedBusinessAgentDemandWindowMs} * INTERVAL '1 millisecond' AS managed_claimable
      FROM claimability
    )
    SELECT (SELECT now_utc FROM clock) AS "observedAt",
           (SELECT COUNT(*) > ${sampleLimit} FROM candidates) AS truncated,
           COUNT(*)::int AS "sampledRows",
           COUNT(*) FILTER (WHERE eligible AND "status" = 'QUEUED')::int AS queued,
           COUNT(*) FILTER (WHERE eligible AND "status" = 'STARTING')::int AS starting,
           COUNT(*) FILTER (WHERE eligible AND "status" = 'READY')::int AS ready,
           COUNT(*) FILTER (WHERE eligible AND "status" = 'FAILED')::int AS failed,
           COUNT(*) FILTER (WHERE NOT eligible)::int AS ineligible,
           COUNT(claimable_at)::int AS claimable,
           COUNT(*) FILTER (WHERE managed_claimable)::int AS "managedClaimable",
           MIN("lastRequestedAt") FILTER (WHERE managed_claimable) AS "oldestManagedDemandAt",
           MIN(claimable_at) AS "oldestClaimableAt",
           COUNT(*) FILTER (WHERE eligible AND "status" = 'READY' AND "readyAt" IS NOT NULL)::int AS "readyWithTimestamp",
           COUNT(*) FILTER (WHERE "status" = 'STARTING' AND claimable_at IS NOT NULL)::int AS "expiredStarting",
           COUNT(*) FILTER (WHERE "status" = 'FAILED' AND claimable_at IS NOT NULL)::int AS "dueRetries",
           COUNT(*) FILTER (WHERE eligible AND "status" = 'FAILED' AND "retryAt" > observed_at)::int AS "retryBackoff",
           COUNT(*) FILTER (WHERE eligible AND "status" = 'READY' AND "readyAt" IS NULL)::int AS "incompleteReady"
    FROM managed
  `;
  if (!row) throw new Error('Business agent diagnostics snapshot unavailable.');

  return {
    observedAt: row.observedAt.toISOString(),
    sampledRows: row.sampledRows,
    truncated: row.truncated,
    lifecycle: {
      queued: row.queued,
      starting: row.starting,
      ready: row.ready,
      failed: row.failed,
      ineligible: row.ineligible,
    },
    queue: {
      claimable: row.claimable,
      managedClaimable: row.managedClaimable,
      oldestManagedDemandAt: row.oldestManagedDemandAt?.toISOString() ?? null,
      oldestClaimableAt: row.oldestClaimableAt?.toISOString() ?? null,
      oldestClaimableAgeMs: row.oldestClaimableAt
        ? Math.max(0, row.observedAt.getTime() - row.oldestClaimableAt.getTime())
        : null,
    },
    warm: {
      databaseReady: row.readyWithTimestamp,
      capacity,
      observedRunning,
      available:
        capacity !== null && observedRunning !== null ? Math.max(0, capacity - observedRunning) : null,
    },
    failureModes: {
      expiredStartingLeases: row.expiredStarting,
      dueRetries: row.dueRetries,
      retryBackoff: row.retryBackoff,
      incompleteReadyRows: row.incompleteReady,
    },
  };
}

interface StatusRow {
  status: BusinessAgentStatus;
  generation: number;
  profileVersion: number;
  updatedAt: Date;
}

/** The caller authorizes the workspace before requesting this model-facing status. */
export async function getBusinessAgentStatus(prisma: DiagnosticsDb, businessId: string) {
  const [row] = await prisma.$queryRaw<StatusRow[]>`
    SELECT agent."status", agent."generation", agent."profileVersion", agent."updatedAt"
    FROM "BusinessAgent" agent
    JOIN "Business" business ON business."id" = agent."businessId"
      AND business."userId" = agent."ownerUserId" AND business."onboardedAt" IS NOT NULL
    JOIN "User" owner ON owner."id" = business."userId" AND owner."isVerified"
    WHERE agent."businessId" = ${businessId} AND agent."profileVersion" = ${businessHermesProfileVersion}
    LIMIT 1
  `;
  return row
    ? {
        status: row.status,
        generation: row.generation,
        profileVersion: row.profileVersion,
        updatedAt: row.updatedAt.toISOString(),
      }
    : null;
}
