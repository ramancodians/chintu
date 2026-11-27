import { Router } from 'express';
import type { Request, Response } from 'express';
import type { PrismaClient } from '../lib/prisma';
import { getAppEnv } from '../config/app-env';

export function createHealthRouter(prisma: PrismaClient) {
  const router = Router();

  router.get('/', (_req: Request, res: Response) => {
    res
      .status(200)
      .json({ status: 'ok', service: 'd10-lite', env: getAppEnv(), timestamp: new Date().toISOString() });
  });

  router.get('/ready', async (_req: Request, res: Response) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });

  return router;
}
