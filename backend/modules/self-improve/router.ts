import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { listChanges, runSelfImprovement, SelfImproveError, serializeChange } from './service';

/**
 * Mounted at /api/self-improve (signed-in business OWNER only; the business is always the caller's own).
 *   GET  /changes?status=   recent changes and proposals
 *   POST /run               manual trigger for the caller's business (202; cooldown + daily budget apply)
 */
export function createSelfImproveRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const ownerBusiness = async (req: Request) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    const business = user?.businessId
      ? await prisma.business.findFirst({ where: { id: user.businessId, userId }, select: { id: true } })
      : null;
    if (!business) throw new SelfImproveError('NOT_FOUND', 'Only the business owner can use this.');
    return business.id;
  };
  const fail = (res: Response, error: unknown) => {
    if (error instanceof SelfImproveError) res.status(error.status).json({ error: error.message, code: error.code });
    else {
      console.error('[self-improve] request failed', error);
      res.status(500).json({ error: 'Self-improvement request failed.' });
    }
  };

  router.get('/changes', async (req, res) => {
    try {
      const businessId = await ownerBusiness(req);
      const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : undefined;
      res.json({ changes: (await listChanges(prisma, businessId, { status, limit: 50 })).map(serializeChange) });
    } catch (error) {
      fail(res, error);
    }
  });

  router.post('/run', async (req, res) => {
    try {
      const businessId = await ownerBusiness(req);
      const run = runSelfImprovement(businessId, { trigger: 'manual' });
      // Cooldown / budget / in-progress errors surface immediately; the Opus run itself continues in the background.
      const early = await Promise.race([run.then(() => null, (e) => e), new Promise((r) => setTimeout(() => r(null), 300))]);
      if (early) throw early;
      res.status(202).json({ started: true });
    } catch (error) {
      fail(res, error);
    }
  });

  return router;
}
