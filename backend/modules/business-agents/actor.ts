import {
  businessAgentMcpClientId,
  businessAgentMcpGrantId,
  businessHermesProfile,
  businessHermesProfileVersion,
} from '../../config/business-agents';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { resolveBusinessTimezone } from '../business/hours';
import { mcpBusinessRights, type ResolveTimezone } from '../mcp/auth';
import type { McpPrincipal } from '../mcp/contracts';
import { activeFeatureIds } from '../payments/features';

export interface ResolvedBusinessAgentActor {
  principal: McpPrincipal;
  actor: 'owner' | 'staff';
  profileName: string;
  generation: number;
  runtimeLeaseToken: string | null;
}

/** Resolve the verified session subject's rights against the requested business and its current runtime. */
export async function resolveBusinessAgentActor(
  prisma: Pick<PrismaClient, '$transaction'>,
  userId: string,
  businessId: string,
  resolveTimezone: ResolveTimezone = resolveBusinessTimezone,
  { requireReady = true }: { requireReady?: boolean } = {},
): Promise<ResolvedBusinessAgentActor | null> {
  if (!userId || !businessId) return null;

  // Read membership, ownership, runtime and entitlements from a single database snapshot.
  return prisma.$transaction(
    async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { isVerified: true } });
      if (!user?.isVerified) return null;

      const agent = await tx.businessAgent.findFirst({
        where: {
          businessId,
          profileVersion: businessHermesProfileVersion,
          ...(requireReady ? { status: 'READY', readyAt: { not: null } } : {}),
          business: { onboardedAt: { not: null }, user: { isVerified: true } },
        },
        select: { ownerUserId: true, profileName: true, generation: true, leaseToken: true },
      });
      if (!agent || agent.profileName !== businessHermesProfile(businessId).name) return null;

      const rights = await mcpBusinessRights(tx, userId, businessId).catch(() => null);
      if (
        !rights ||
        rights.businessOwnerUserId !== agent.ownerUserId ||
        !rights.scopes.includes('biz:ai:use')
      ) {
        return null;
      }

      const [timezone, features] = await Promise.all([
        resolveTimezone(tx, businessId),
        activeFeatureIds(tx, businessId),
      ]);
      return {
        actor: userId === rights.businessOwnerUserId ? 'owner' : 'staff',
        profileName: agent.profileName,
        generation: agent.generation,
        runtimeLeaseToken: agent.leaseToken,
        principal: {
          subjectUserId: userId,
          businessOwnerUserId: rights.businessOwnerUserId,
          clientId: businessAgentMcpClientId,
          grantId: businessAgentMcpGrantId(agent.generation),
          businessId,
          scopes: rights.scopes,
          timezone,
          features,
        },
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
