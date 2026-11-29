import {
  aiSubscriptionPlans,
  availableModelLevels,
  openRouterModels,
  type AiModelLevel,
} from '../../config/ai-models';
import type { PrismaClient } from '../../generated/prisma/client';
import { McpDomainError } from '../mcp/contracts';
import { hasPaidTerm } from '../payments/plan-entitlement';

const preferredPlanIds = Object.keys(aiSubscriptionPlans).reverse();

export async function getAiModelAccess(prisma?: PrismaClient, businessId?: string | null) {
  const at = new Date();
  const plans = prisma && businessId
    ? await prisma.businessPlanSubscription.findMany({
        where: {
          businessId,
          planId: { in: preferredPlanIds },
          status: { not: 'CANCELLED' },
          paidFrom: { lte: at },
          paidThrough: { gt: at },
        },
        select: { planId: true, paidFrom: true, paidThrough: true },
      })
    : [];
  const validPlans = new Set(plans.filter((plan) => hasPaidTerm(plan, at)).map((plan) => plan.planId));
  const planId = preferredPlanIds.find((id) => validPlans.has(id)) ?? null;
  const levels = availableModelLevels(planId);
  return {
    plan_id: planId,
    levels: levels.map((level) => ({ level, model: openRouterModels.text[level] })),
  };
}

export async function resolveAiModelLevel(
  prisma?: PrismaClient,
  businessId?: string | null,
  requested?: AiModelLevel,
) {
  if (!requested || requested === 'fast') return 'fast';
  const { levels } = await getAiModelAccess(prisma, businessId);
  if (!levels.some(({ level }) => level === requested)) {
    throw new McpDomainError(
      'FORBIDDEN',
      'This model level requires a higher active Chintu AI subscription.',
    );
  }
  return requested;
}
