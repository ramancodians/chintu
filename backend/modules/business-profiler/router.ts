import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { requireAiBusinessAccess, sendAiCreditError } from '../ai-credits/integration';
import { AI_CREDIT_FEATURES } from '../ai-credits/pricing';
import {
  assertPlaceId,
  BusinessProfilerError,
  getBusinessProfiler,
  linkableBusinessId,
  type BusinessProfilerService,
} from './service';

/**
 * Mounted at /api/business-profiler (signed-in users).
 *   POST /                 { placeId }  start (or return) the profile job; ?refresh=true re-runs it. 202 when started.
 *   GET  /:placeId         current profile + status (404 when never requested)
 * A Google Place ID is required; free-text names are refused with 400. The profile is linked to the caller's
 * primary business when that business is this place (or has no place yet).
 */
export function createBusinessProfilerRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  service: BusinessProfilerService = getBusinessProfiler(prisma),
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const fail = (res: Response, error: unknown) => {
    if (sendAiCreditError(res, error)) return;
    if (error instanceof BusinessProfilerError) res.status(error.status).json({ error: error.message });
    else {
      console.error('[business-profiler] request failed', error);
      res.status(500).json({ error: 'Could not load the business profile. Try again.' });
    }
  };

  router.post('/', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const placeId = assertPlaceId(body.placeId);
      const userId = (req as UserAuthedRequest).userId;
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
      if (user?.businessId)
        await requireAiBusinessAccess(prisma, user.businessId, userId, AI_CREDIT_FEATURES.PROFILE_REFRESH);
      const businessId = await linkableBusinessId(prisma, user?.businessId, placeId);
      const refresh = req.query.refresh === 'true' || req.query.refresh === '1';
      const { profile, started } = await service.start({
        placeId,
        refresh,
        userId,
        businessId,
        creditBusinessId: user?.businessId,
        channel: 'web',
      });
      res.status(started ? 202 : 200).json({ started, profile });
    } catch (error) {
      fail(res, error);
    }
  });

  router.get('/:placeId', async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      const profile = await service.get(String(req.params.placeId));
      if (!profile) res.status(404).json({ error: 'No profile for that place yet. POST it first.' });
      else res.json({ profile });
    } catch (error) {
      fail(res, error);
    }
  });

  return router;
}
