import { businessHermesProfile, businessHermesProfileVersion } from '../../config/business-agents';
import type { Prisma } from '../../generated/prisma/client';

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
      readyAt: null,
    },
  });
  return tx.businessAgent.findFirst({
    where: { businessId: business.id, ownerUserId, profileVersion: businessHermesProfileVersion },
  });
}
