import { Router, type Request } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { createAuditLog } from '../audit';
import {
  getBusinessReceptionBookingPolicy,
  setBusinessReceptionBookingPolicy,
} from './reception-booking-store';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const policyBody = z
  .strictObject({ enabled: z.boolean(), serviceIds: z.array(id).max(24) })
  .refine(({ enabled, serviceIds }) => !enabled || serviceIds.length > 0);

function ownerScope(req: Request) {
  const businessId = id.safeParse(req.params.businessId);
  return businessId.success
    ? { businessId: businessId.data, ownerUserId: (req as UserAuthedRequest).userId }
    : null;
}

/** The verified owner configures the customer's call capability outside the Hermes conversation. */
export function createBusinessReceptionBookingRouter(db: PrismaClient, jwtSecret: string) {
  const router = Router();
  const audit = createAuditLog(db);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(requireUserAuth(jwtSecret));

  router.get('/:businessId/policy', async (req, res) => {
    const scope = ownerScope(req);
    const policy = scope && (await getBusinessReceptionBookingPolicy(db, scope));
    if (!policy) res.status(404).json({ code: 'RECEPTION_BOOKING_UNAVAILABLE' });
    else res.json({ policy });
  });

  router.put('/:businessId/policy', async (req, res) => {
    const scope = ownerScope(req);
    const body = policyBody.safeParse(req.body);
    if (!scope || !body.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    if (!(await getBusinessReceptionBookingPolicy(db, scope))) {
      res.status(404).json({ code: 'RECEPTION_BOOKING_UNAVAILABLE' });
      return;
    }
    const policy = await setBusinessReceptionBookingPolicy(db, { ...scope, ...body.data });
    audit.enqueue({
      source: 'agent',
      action: 'agent.reception_booking.policy',
      outcome: policy ? 'success' : 'denied',
      actorUserId: scope.ownerUserId,
      businessId: scope.businessId,
      targetType: 'business_reception_booking_policy',
    });
    if (policy) res.json({ policy });
    else res.status(409).json({ code: 'RECEPTION_BOOKING_POLICY_UNAVAILABLE' });
  });

  return router;
}
