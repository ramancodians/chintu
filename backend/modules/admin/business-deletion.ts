import { cacheKeys, del as cacheDel } from '../../lib/cache';
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../lib/prisma';
import { AdminMutationError, adminDeleteInput, adminResourceId } from './mutations';

export const adminBusinessDeleteInput = adminDeleteInput.extend({ force: z.literal(true).optional() });

type Blocker = 'billing' | 'calling' | 'messaging' | 'website' | 'work' | 'integrations' | 'assets';

type DependencyCheck = {
  category: Blocker;
  table: string;
  columns?: readonly string[];
  condition?: string;
};

// Prisma writes these timestamp-without-time-zone columns as UTC wall-clock values.
const utcNow = "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')";

// Historical records stay under their original business ID. Only dependencies with unsettled work,
// a live provider link, or a public surface can prevent removal of the business itself.
const checks: readonly DependencyCheck[] = [
  {
    category: 'billing',
    table: 'BusinessPlanSubscription',
    columns: ['status', 'paidThrough'],
    condition: `"status" IN ('CREATED', 'ACTIVE') OR "paidThrough" > ${utcNow}`,
  },
  {
    category: 'billing',
    table: 'BusinessFeature',
    columns: ['paidThrough'],
    condition: `"paidThrough" > ${utcNow}`,
  },
  { category: 'billing', table: 'FeatureOrder', columns: ['status'], condition: `"status" = 'CREATED'` },
  { category: 'billing', table: 'Payment', columns: ['status'], condition: `"status" = 'PENDING'` },
  {
    category: 'billing',
    table: 'AiCreditAccount',
    columns: ['availableCredits', 'heldCredits'],
    condition: '"availableCredits" > 0 OR "heldCredits" > 0',
  },
  { category: 'work', table: 'AiCreditJob', columns: ['status'], condition: `"status" = 'pending'` },
  { category: 'calling', table: 'BusinessPhoneNumber' },
  { category: 'calling', table: 'CallBridgeFeed' },
  {
    category: 'calling',
    table: 'CallingSetupRequest',
    columns: ['status'],
    condition: `"status" IN ('SUBMITTED', 'APPROVED')`,
  },
  {
    category: 'calling',
    table: 'Call',
    columns: ['status'],
    condition: `"status" NOT IN ('COMPLETED', 'FAILED')`,
  },
  {
    category: 'messaging',
    table: 'WhatsAppWebSession',
    columns: ['status'],
    condition: `"status" <> 'DISCONNECTED'`,
  },
  {
    category: 'messaging',
    table: 'WhatsAppAccount',
    columns: ['status'],
    condition: `"status" NOT IN ('DISCONNECTED', 'TOKEN_REVOKED')`,
  },
  {
    category: 'messaging',
    table: 'CommunicationWorkflowRule',
    columns: ['status'],
    condition: `"status" = 'ACTIVE'`,
  },
  {
    category: 'messaging',
    table: 'CommunicationDelivery',
    columns: ['status'],
    condition: `"status" IN ('QUEUED', 'SENDING', 'UNCERTAIN')`,
  },
  {
    category: 'messaging',
    table: 'CommunicationCampaign',
    columns: ['stage'],
    condition: `"stage" = 'QUEUED'`,
  },
  {
    category: 'messaging',
    table: 'OwnerMarketingAction',
    columns: ['status'],
    condition: `"status" IN ('QUEUED', 'SENDING', 'UNCERTAIN')`,
  },
  { category: 'website', table: 'BusinessWebsite', columns: ['published'], condition: '"published"' },
  {
    category: 'work',
    table: 'Booking',
    columns: ['status', 'endsAt'],
    condition: `"status" IN ('SCHEDULED', 'CONFIRMED') AND "endsAt" > ${utcNow}`,
  },
  {
    category: 'integrations',
    table: 'McpGrant',
    columns: ['revokedAt', 'expiresAt'],
    condition: `"revokedAt" IS NULL AND "expiresAt" > ${utcNow}`,
  },
  {
    category: 'integrations',
    table: 'McpOperation',
    columns: ['status', 'expiresAt'],
    condition: `"status" = 'PENDING' AND "expiresAt" > ${utcNow}`,
  },
  {
    category: 'integrations',
    table: 'BusinessInvitation',
    columns: ['revokedAt', 'acceptedAt', 'expiresAt'],
    condition: `"revokedAt" IS NULL AND "acceptedAt" IS NULL AND "expiresAt" > ${utcNow}`,
  },
  { category: 'integrations', table: 'GooglePresenceBinding' },
];

export const businessDeletionReadGrants = checks.map(({ table, columns = [] }) => ({
  table,
  columns: ['businessId', ...columns],
}));

export async function businessDeletionRoleReady(prisma: PrismaClient) {
  const grants = businessDeletionReadGrants.flatMap(({ table, columns }) =>
    columns.map((column) => Prisma.sql`(${`public."${table}"`}::text, ${column}::text)`),
  );
  const [result] = await prisma.$queryRaw<Array<{ ready: boolean }>>`
    SELECT has_table_privilege(current_user, 'public."Business"', 'DELETE')
      AND has_column_privilege(current_user, 'public."Business"', 'id', 'SELECT')
      AND has_column_privilege(current_user, 'public."Business"', 'updatedAt', 'UPDATE')
      AND bool_and(has_column_privilege(current_user, required.relation, required.column_name, 'SELECT'))
      AS ready
    FROM (VALUES ${Prisma.join(grants)}) AS required(relation, column_name)
  `;
  return Boolean(result?.ready);
}

export class BusinessDeletionBlockedError extends AdminMutationError {
  constructor(readonly details: Blocker[]) {
    super(409, 'BUSINESS_HAS_DEPENDENCIES', 'Resolve this business’s linked activity before deleting it.');
  }
}

async function hasBusinessAssets(root: string, businessId: string) {
  // The sidecar must mount the real production data root. Any files below these roots may be
  // referenced outside the admin, including audio and image URLs that read storage directly.
  if (!(await stat(root)).isDirectory()) throw new Error('The business data root is unavailable.');
  for (const directory of ['call-audio', 'images', 'kyc']) {
    try {
      await lstat(path.join(root, directory, businessId));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return false;
}

export function createLocalAdminBusinessMutations(
  prisma: PrismaClient,
  options: { dataRoot?: string; protectedBusinessIds?: Iterable<string> } = {},
) {
  const dataRoot = options.dataRoot ?? path.resolve(import.meta.dir, '../../data');
  const protectedBusinessIds = new Set(options.protectedBusinessIds);

  async function deletionBlockers(
    businessId: string,
    db: Pick<PrismaClient, '$queryRaw'> = prisma,
  ): Promise<Blocker[]> {
    if (!adminResourceId.test(businessId))
      throw new AdminMutationError(400, 'INVALID_BUSINESS_ID', 'The business ID is invalid.');
    const queries = checks.map(({ category, table, condition }) => {
      // Table names and predicates come only from the fixed schema inventory above.
      const relation = Prisma.raw(`public."${table}"`);
      const predicate = condition ? Prisma.raw(`AND (${condition})`) : Prisma.empty;
      return Prisma.sql`
        SELECT ${category}::text AS category
        WHERE EXISTS (
          SELECT 1 FROM ${relation} WHERE "businessId" = ${businessId} ${predicate}
        )
      `;
    });
    const [rows, hasAssets] = await Promise.all([
      db.$queryRaw<Array<{ category: Blocker }>>(Prisma.join(queries, ' UNION ')),
      hasBusinessAssets(dataRoot, businessId),
    ]);
    const blockers = rows.map(({ category }) => category);
    if (protectedBusinessIds.has(businessId) && !blockers.includes('integrations')) {
      blockers.push('integrations');
    }
    if (hasAssets) blockers.push('assets');
    return blockers.sort();
  }

  return {
    deletionBlockers,
    async deleteBusiness(id: string, { force = false } = {}) {
      await prisma.$transaction(async (tx) => {
        const [business] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM public."Business" WHERE id = ${id} FOR UPDATE
        `;
        if (!business) throw new AdminMutationError(404, 'BUSINESS_NOT_FOUND', 'Business was not found.');
        if (!force) {
          const blockers = await deletionBlockers(business.id, tx);
          if (blockers.length) throw new BusinessDeletionBlockedError(blockers);
        }

        // The existing owner FK points from Business to User. Deleting Business only clears
        // users' primary business links and memberships through their own foreign keys.
        await tx.business.deleteMany({ where: { id: business.id } });
      });
      await cacheDel(cacheKeys.businessExists(id), cacheKeys.liveIvr(id));
    },
  };
}
