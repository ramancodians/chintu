import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import {
  getAction,
  getStatus,
  GathererError,
  listActions,
  optOut,
  pause,
  planNext,
  regeneratePersona,
  resume,
  serializeAction,
} from './service';

/**
 * Mounted at /api/data-gatherer (signed-in users). The business is always the caller's own (User.businessId).
 *   GET  /status          checklist, persona, next contact, opt-out state
 *   GET  /actions         logged decisions (?limit)
 *   GET  /actions/:id     one decision with full details
 *   POST /pause           { reason? }
 *   POST /resume          turn it back on (owner only after an opt-out)
 *   POST /opt-out         permanent opt-out (owner only)
 *   POST /persona         regenerate persona.md now
 */
export function createDataGathererRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const scope = async (req: Request) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user?.businessId) throw new GathererError('NOT_FOUND', 'Create your business first.');
    const owned = await prisma.business.findFirst({
      where: { id: user.businessId, userId },
      select: { id: true },
    });
    return { userId, businessId: user.businessId, isOwner: Boolean(owned) };
  };
  const handle =
    (fn: (req: Request, s: { userId: string; businessId: string; isOwner: boolean }) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        res.json(await fn(req, await scope(req)));
      } catch (error) {
        if (error instanceof GathererError)
          res.status(error.status).json({ error: error.message, code: error.code });
        else {
          console.error('[data-gatherer] request failed', error);
          res.status(500).json({ error: 'Data Gatherer request failed.' });
        }
      }
    };
  const reason = (req: Request) => {
    const value = (req.body as Record<string, unknown> | undefined)?.reason;
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 500) : 'Paused from the app';
  };

  router.get(
    '/status',
    handle((_req, s) => getStatus(prisma, s.businessId)),
  );
  router.get(
    '/actions',
    handle(async (req, s) => ({
      actions: await listActions(prisma, s.businessId, { limit: Number(req.query.limit) || 20 }),
    })),
  );
  router.get(
    '/actions/:id',
    handle(async (req, s) => ({
      action: serializeAction(await getAction(prisma, s.businessId, String(req.params.id)), true),
    })),
  );
  router.post(
    '/pause',
    handle(async (req, s) => ({
      action: serializeAction(await pause(prisma, s.businessId, `owner-app:${s.userId}`, reason(req))),
    })),
  );
  router.post(
    '/resume',
    handle(async (_req, s) => {
      const action = await resume(prisma, s.businessId, `owner-app:${s.userId}`, s.isOwner);
      const next = await planNext(s.businessId);
      return { action: serializeAction(action), next_contact: next ? serializeAction(next) : null };
    }),
  );
  router.post(
    '/opt-out',
    handle(async (_req, s) => {
      if (!s.isOwner) throw new GathererError('FORBIDDEN', 'Only the owner can opt out.');
      return { action: serializeAction(await optOut(prisma, s.businessId, 'app', `owner-app:${s.userId}`)) };
    }),
  );
  router.post(
    '/persona',
    handle((_req, s) => regeneratePersona(s.businessId, { force: true })),
  );
  return router;
}
