/**
 * /api/calls/number — the business's own phone number (user JWT, owner only).
 *
 * Reference: D10 backend/routes/clinics.ts `/:clinicId/calling-settings/number` (+ `/activate`). D10
 * puts the clinic id in the path and checks ownership; Chintu resolves the business from the signed-in
 * user's primary business on the server and never accepts a business id from the client.
 *
 *   GET    /           → { number, entitlement, provisioningMode, purchasesEnabled }
 *   GET    /available  ?country&type&pattern&region&limit → { numbers }   (paid plan; read-only Plivo)
 *   POST   /           { phoneNumber, country?, type? } → 201 { number }    (paid plan; 402 PAID_PLAN_REQUIRED)
 *   DELETE /           → { released: true }
 *
 * Mount BEFORE /api/calls so its `/:id` route does not shadow `/number`.
 */
import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { PhoneNumberError, PhoneNumberService } from './numbers';
import { NUMBER_TYPES } from './providers/plivo-numbers';

const Country = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/);

const SearchQuery = z.object({
  country: Country.optional(),
  type: z.enum(NUMBER_TYPES).optional(),
  pattern: z
    .string()
    .trim()
    .regex(/^\d{1,10}$/)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  region: z
    .string()
    .trim()
    .max(60)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  limit: z.coerce.number().int().min(1).max(20).optional(),
});

const PurchaseBody = z.object({
  phoneNumber: z
    .string()
    .trim()
    .regex(/^\+?[1-9]\d{7,14}$/),
  country: Country.optional(),
  type: z.enum(NUMBER_TYPES).optional(),
});

function sendError(res: Response, error: unknown) {
  if (error instanceof z.ZodError) {
    res
      .status(400)
      .json({ error: 'Invalid request', code: 'INVALID_REQUEST', details: z.treeifyError(error) });
    return;
  }
  if (error instanceof PhoneNumberError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  console.error('[calling/numbers]', error);
  res.status(500).json({ error: 'Internal server error' });
}

export function createPhoneNumberRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  service: PhoneNumberService = new PhoneNumberService(prisma),
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  /** The caller's primary business; only its owner manages the number (it is a paid resource). */
  async function ownerBusiness(req: Request): Promise<{ userId: string; businessId: string }> {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { businessId: true, business: { select: { userId: true } } },
    });
    if (!user?.businessId) throw new PhoneNumberError(403, 'NO_BUSINESS', 'Set up your business first.');
    if (user.business?.userId !== userId)
      throw new PhoneNumberError(403, 'OWNER_ONLY', 'Only the business owner can manage the phone number.');
    return { userId, businessId: user.businessId };
  }

  router.get('/', async (req: Request, res: Response) => {
    try {
      const { businessId } = await ownerBusiness(req);
      res.setHeader('Cache-Control', 'no-store');
      res.json(await service.getNumberStatus(businessId));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/available', async (req: Request, res: Response) => {
    try {
      const { businessId } = await ownerBusiness(req);
      const query = SearchQuery.parse(req.query);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ numbers: await service.search(businessId, query) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/', async (req: Request, res: Response) => {
    try {
      const { userId, businessId } = await ownerBusiness(req);
      const body = PurchaseBody.parse(req.body ?? {});
      const result = await service.purchase(businessId, userId, body);
      res.status(result.created ? 201 : 200).json({ number: result.number });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/', async (req: Request, res: Response) => {
    try {
      const { businessId } = await ownerBusiness(req);
      res.json(await service.release(businessId));
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
