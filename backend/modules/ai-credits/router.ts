import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { selectedWorkspace } from '../../middleware/selected-workspace';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { webSessionPrincipal } from '../mcp/auth';
import { McpDomainError, type JsonObject, type McpPrincipal } from '../mcp/contracts';
import { createAiCreditReadApi, type AiCreditQuotePolicy, type AiCreditReadService } from './mcp-tools';

function numericQuery(query: Request['query'], key: string) {
  const value = query[key];
  return typeof value === 'string' && /^\d{1,10}$/.test(value) ? { ...query, [key]: Number(value) } : query;
}

export function createAiCreditRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  credits: AiCreditReadService,
  pricing: AiCreditQuotePolicy,
) {
  const api = createAiCreditReadApi(credits, pricing);
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.use(requireUserAuth(jwtSecret));

  function read(
    handler: (db: PrismaClient, principal: McpPrincipal, args: unknown) => Promise<JsonObject>,
    args: (req: Request) => unknown = (req) => req.query,
  ) {
    return async (req: Request, res: Response) => {
      const userId = (req as UserAuthedRequest).userId;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, businessId: true },
      });
      if (!user) {
        res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Sign in to check AI credits.' } });
        return;
      }
      const principal = await webSessionPrincipal(prisma, user);
      if (!principal) {
        res
          .status(403)
          .json({ error: { code: 'FORBIDDEN', message: 'Set up or join a business to check AI credits.' } });
        return;
      }
      if (!selectedWorkspace(req, res, principal.businessId)) return;
      try {
        res.json(await handler(prisma, principal, args(req)));
      } catch (error) {
        if (error instanceof z.ZodError) {
          res
            .status(400)
            .json({ error: { code: 'INVALID_ARGUMENT', message: 'Check the credit inquiry fields.' } });
        } else if (error instanceof McpDomainError) {
          const statuses: Record<string, number> = {
            FORBIDDEN: 403,
            NOT_FOUND: 404,
            INVALID_ARGUMENT: 400,
            TEMPORARILY_UNAVAILABLE: 503,
          };
          res
            .status(statuses[error.code] ?? 503)
            .json({ error: { code: error.code, message: error.message } });
        } else {
          throw error;
        }
      }
    };
  }

  router.get('/balance', read(api.balance));
  router.get(
    '/activity',
    read(api.activity, (req) => numericQuery(req.query, 'limit')),
  );
  router.get(
    '/estimate',
    read(api.estimate, (req) => numericQuery(req.query, 'requested_units')),
  );
  router.get(
    '/receipts/:jobId',
    read(
      (db, principal, args) =>
        principal.scopes.includes('biz:billing:read')
          ? api.receipt(db, principal, args)
          : api.ownReceipt(db, principal, args),
      (req) => ({ ...req.query, job_id: req.params.jobId }),
    ),
  );
  return router;
}
