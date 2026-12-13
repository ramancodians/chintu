import { Router, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { webSessionPrincipal, type ResolveTimezone } from './auth';
import { createMcpExecutor, type McpExecutor } from './executor';
import type { McpRegistry } from './registry';
import { operationActivity } from './activity';
import { z } from 'zod';

const mobileOperations = new Map([
  ['prepare_booking', 'BOOKING_CREATE'], ['prepare_payment_link', 'PAYMENT_LINK_CREATE'],
  ['prepare_payment_record', 'PAYMENT_RECORD'],
]);

async function principalFor(
  prisma: PrismaClient,
  req: UserAuthedRequest,
  res: Response,
  resolveTimezone?: ResolveTimezone,
) {
  const user = await prisma.user.findUnique({
    where: { id: req.userId },
    select: { id: true, businessId: true },
  });
  if (!user) {
    res.status(401).json({ error: 'Invalid token' });
    return null;
  }
  const requested = req.params.businessId;
  if (requested !== undefined && (typeof requested !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requested))) {
    res.status(400).json({ code: 'INVALID_WORKSPACE' });
    return null;
  }
  const principal = await webSessionPrincipal(prisma, user, resolveTimezone, requested);
  if (!principal) {
    res.status(403).json({ error: 'Set up or join a business before using business tools.' });
    return null;
  }
  return principal;
}

/**
 * WebMCP session API for the in-browser agent (`navigator.modelContext`). Authenticated with the signed-in
 * chintu JWT; principal = this user + their business + every scope they hold there (clientId 'webmcp',
 * grantId 'session'). Tool errors are HTTP 200 `{ error }`; auth problems are 4xx.
 *
 *   GET  /tools        → { tools: [{ name, description, inputSchema, annotations, scope }] }
 *   POST /tools/:name  { arguments } → { result } | { error: { code, message } }
 */
export function createMcpSessionRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  registry: McpRegistry,
  options: { resolveTimezone?: ResolveTimezone; executor?: McpExecutor } = {},
) {
  const executor = options.executor ?? createMcpExecutor(prisma, jwtSecret, registry);
  const router = Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: true, legacyHeaders: false }));
  router.use(requireUserAuth(jwtSecret));
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get(['/businesses/:businessId/activity', '/businesses/:businessId/activity/:operationId'], async (req, res) => {
    const id = z.uuid().optional().safeParse(req.params.operationId);
    if (!id.success) { res.status(400).json({ code: 'INVALID_REQUEST' }); return; }
    const principal = await principalFor(prisma, req as unknown as UserAuthedRequest, res, options.resolveTimezone);
    if (!principal) return;
    const actions = executor.listTools(principal).flatMap((tool) => {
      const action = mobileOperations.get(tool.name);
      return action && tool.annotations?.readOnlyHint === false ? [action] : [];
    });
    const items = await operationActivity(prisma, principal, actions, id.data);
    if (id.data && !items.length) { res.status(404).json({ code: 'NOT_FOUND' }); return; }
    res.json({items});
  });

  router.get(['/tools', '/businesses/:businessId/tools'], async (req, res) => {
    const principal = await principalFor(
      prisma,
      req as unknown as UserAuthedRequest,
      res,
      options.resolveTimezone,
    );
    if (!principal) return;
    res.json({
      tools: executor.listTools(principal).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations ?? {},
        scope: tool.scope,
      })),
    });
  });

  router.post(['/tools/:name', '/businesses/:businessId/tools/:name'], async (req, res) => {
    const principal = await principalFor(
      prisma,
      req as unknown as UserAuthedRequest,
      res,
      options.resolveTimezone,
    );
    if (!principal) return;
    const body = (req.body ?? {}) as { arguments?: unknown };
    const outcome = await executor.callTool(principal, String(req.params.name), body.arguments ?? {});
    if (outcome.ok) res.json({ result: outcome.result });
    else res.json({ error: { ...outcome.error, receipt_id: outcome.receiptId } });
  });

  return router;
}
