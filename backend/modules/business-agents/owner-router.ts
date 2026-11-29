import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { chintuLanguages } from '../../../shared/locales';
import { aiModelLevels } from '../../config/ai-models';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { McpDomainError } from '../mcp/contracts';
import type { McpExecutor } from '../mcp/executor';
import { resolveBusinessAgentActor, type ResolvedBusinessAgentActor } from './actor';
import type { HermesRuntime } from './hermes-client';
import { businessAgentTurnDeadlineMs, createOwnerAgentTools } from './owner-tools';

const businessId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const turnBody = z
  .object({
    conversation_id: z.uuid(),
    request_id: z.uuid(),
    text: z.string().trim().min(1).max(3_000),
    language: z.enum(chintuLanguages).default('en'),
    model_level: z.enum(aiModelLevels).optional(),
  })
  .strict();
const confirmationBody = z
  .object({
    confirmed: z.literal(true),
    operation_token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  })
  .strict();

export function createOwnerAgentRouter(
  db: PrismaClient,
  jwtSecret: string,
  executor: Pick<McpExecutor, 'listTools' | 'callTool'>,
  resolveRuntime: (actor: ResolvedBusinessAgentActor) => Promise<HermesRuntime | null>,
) {
  const router = Router();
  const tools = createOwnerAgentTools(db, executor, resolveRuntime);
  router.use(requireUserAuth(jwtSecret));
  router.use(rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false }));
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  function refreshActor(req: Request, id: string) {
    return () => resolveBusinessAgentActor(db, (req as UserAuthedRequest).userId, id);
  }

  router.post('/:businessId/turn', async (req, res) => {
    const id = businessId.safeParse(req.params.businessId);
    const input = turnBody.safeParse(req.body);
    if (!id.success || !input.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    const currentActor = refreshActor(req, id.data);
    const actor = await currentActor();
    if (!actor) {
      res.status(403).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
      return;
    }
    const cancelled = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) cancelled.abort();
    };
    res.once('close', onClose);
    const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(businessAgentTurnDeadlineMs)]);
    try {
      const result = await tools.turn(
        actor,
        currentActor,
        {
          conversationId: input.data.conversation_id,
          requestId: input.data.request_id,
          text: input.data.text,
          language: input.data.language,
          modelLevel: input.data.model_level,
        },
        signal,
      );
      signal.throwIfAborted();
      res.json(result);
    } catch (error) {
      if (cancelled.signal.aborted) return;
      routeError(res, error, signal.aborted);
    } finally {
      res.off('close', onClose);
    }
  });

  router.post('/:businessId/operations/:operationId/confirm', async (req, res) => {
    const id = businessId.safeParse(req.params.businessId);
    const operation = z.uuid().safeParse(req.params.operationId);
    const input = confirmationBody.safeParse(req.body);
    if (!id.success || !operation.success || !input.success) {
      res.status(400).json({ code: 'INVALID_CONFIRMATION' });
      return;
    }
    const actor = await refreshActor(req, id.data)();
    if (!actor) {
      res.status(403).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
      return;
    }
    try {
      const result = await tools.confirm(actor.principal, operation.data, input.data.operation_token);
      if (result.ok) res.json({ result: result.result });
      else if (['FORBIDDEN', 'NOT_FOUND', 'INVALID_CONFIRMATION'].includes(result.error.code))
        res.status(403).json({ code: result.error.code, receipt_id: result.receiptId });
      else res.status(409).json({ code: result.error.code, receipt_id: result.receiptId });
    } catch (error) {
      routeError(res, error);
    }
  });

  return router;
}

function routeError(res: Response, error: unknown, expired = false) {
  if (error instanceof McpDomainError) {
    res.status(error.code === 'NOT_FOUND' ? 404 : 403).json({ code: error.code });
  } else {
    res.status(expired ? 504 : 502).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
  }
}
