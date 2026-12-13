import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { selectedWorkspace } from '../../middleware/selected-workspace';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { FeatureBillingService, featureStatuses } from './features';
import { completeSetup, setupStatus } from './features-setup';
import { PaymentsError } from './service';

const checkoutSchema = z.object({ features: z.array(z.string().min(1).max(40)).min(1).max(20) }).strict();
const verifySchema = z
  .object({
    orderId: z.string().min(1).max(100),
    paymentId: z.string().min(1).max(100),
    signature: z.string().min(1).max(200),
  })
  .strict();

async function primaryBusinessId(prisma: PrismaClient, userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      businessId: true,
      businesses: { select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 },
    },
  });
  return user?.businessId ?? user?.businesses[0]?.id ?? null;
}

/**
 * Mounted at /api/billing (user JWT). The business's own feature plan with Chintu:
 *   GET  /features          → { features: FeatureStatus[] } (catalogue + what is active)
 *   POST /checkout          { features } → Razorpay order for checkout.js (owner only)
 *   POST /checkout/verify   { orderId, paymentId, signature } → { features } after activation
 *   GET  /setup             → { setup: [{ id, setupCompleted, ready }] } for active features
 *   POST /setup/:feature/complete  (accountant body: { taxNumber? , registrationNumber?, noGst? })
 */
export function createFeaturesRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  service = new FeatureBillingService(prisma),
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const handle =
    (fn: (req: Request, res: Response, userId: string) => Promise<void>) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        await fn(req, res, (req as UserAuthedRequest).userId);
      } catch (error) {
        if (error instanceof PaymentsError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        if (error instanceof z.ZodError) {
          res.status(400).json({ error: 'Invalid request' });
          return;
        }
        next(error);
      }
    };

  const requireBusiness = async (userId: string) => {
    const businessId = await primaryBusinessId(prisma, userId);
    if (!businessId) throw new PaymentsError(403, 'Set up your business first.');
    return businessId;
  };

  router.get(
    '/features',
    handle(async (req, res, userId) => {
      const businessId = await primaryBusinessId(prisma, userId);
      if (selectedWorkspace(req, res, businessId)) res.json({ features: await featureStatuses(prisma, businessId) });
    }),
  );

  router.post(
    '/checkout',
    handle(async (req, res, userId) => {
      const body = checkoutSchema.parse(req.body);
      res.json(await service.createCheckout(await requireBusiness(userId), userId, body.features));
    }),
  );

  router.post(
    '/checkout/verify',
    handle(async (req, res, userId) => {
      const body = verifySchema.parse(req.body);
      res.json({ features: await service.verifyCheckout(await requireBusiness(userId), body) });
    }),
  );

  router.get(
    '/setup',
    handle(async (_req, res, userId) => {
      res.json({ setup: await setupStatus(prisma, await requireBusiness(userId)) });
    }),
  );

  router.post(
    '/setup/:feature/complete',
    handle(async (req, res, userId) => {
      const businessId = await requireBusiness(userId);
      res.json({ setup: await completeSetup(prisma, businessId, String(req.params.feature), req.body) });
    }),
  );

  return router;
}
