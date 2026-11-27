/**
 * Is this business on a paid Chintu plan right now?
 *
 * Reference: D10 backend/modules/payments/clinic-plan-entitlement.ts. `hasPaidTerm` is copied verbatim;
 * `paidBusinessPlan` is D10's `paidClinicPlan` reduced to Chintu's single BusinessPlanSubscription table
 * (D10 reads the paid window from PaymentSubscriptionCharge rows and also accepts sponsorships; Chintu
 * has neither yet). `canProvisionNumber` mirrors D10's `getClinicPlanEntitlement().canProvisionNumber`,
 * which D10 gates on a paid Digital Receptionist plan + number subscription; Chintu gates on any paid plan.
 */
import type { BusinessPlanSubscription, Prisma, PrismaClient } from '../../generated/prisma/client';

type PlanDb = PrismaClient | Prisma.TransactionClient;

type PaidTerm = Pick<BusinessPlanSubscription, 'paidFrom' | 'paidThrough'>;

export function hasPaidTerm(subscription: PaidTerm | null | undefined, at = new Date()): boolean {
  return (
    !!subscription?.paidFrom &&
    !!subscription.paidThrough &&
    subscription.paidFrom <= at &&
    subscription.paidThrough > at
  );
}

/** The business's subscription whose paid term covers `at`, or null. */
export async function paidBusinessPlan(db: PlanDb, businessId: string, at = new Date()) {
  const subscription = await db.businessPlanSubscription.findFirst({
    where: {
      businessId,
      status: { not: 'CANCELLED' },
      paidFrom: { lte: at },
      paidThrough: { gt: at },
    },
    orderBy: [{ paidThrough: 'desc' }, { createdAt: 'desc' }],
  });
  return subscription && hasPaidTerm(subscription, at) ? subscription : null;
}

export interface BusinessPlanEntitlement {
  businessId: string;
  paid: boolean;
  planId: string | null;
  paidThrough: Date | null;
  canProvisionNumber: boolean;
}

export async function getBusinessPlanEntitlement(
  db: PlanDb,
  businessId: string,
  at = new Date(),
): Promise<BusinessPlanEntitlement> {
  const [plan, callingRow] = await Promise.all([
    paidBusinessPlan(db, businessId, at),
    db.businessFeature.findUnique({
      where: { businessId_featureId: { businessId, featureId: 'calling' } },
      select: { paidThrough: true },
    }),
  ]);
  const calling = !!callingRow && callingRow.paidThrough > at;
  return {
    businessId,
    paid: !!plan || calling,
    planId: plan?.planId ?? (calling ? 'calling' : null),
    paidThrough: plan?.paidThrough ?? (calling ? callingRow!.paidThrough : null),
    // The Calling feature (onboarding checkout) or a legacy paid plan row.
    canProvisionNumber: !!plan || calling,
  };
}
