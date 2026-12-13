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
import { admitBusinessAgentUse, releaseBusinessAgentUse } from './runtime-demand';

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

  function signedInUserId(req: Request) {
    return (req as UserAuthedRequest).userId;
  }

  router.get('/:businessId/capabilities', async (req, res) => {
    const id = businessId.safeParse(req.params.businessId);
    if (!id.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    const actor = await resolveBusinessAgentActor(db, signedInUserId(req), id.data, undefined, {
      requireReady: false,
    });
    if (!actor) {
      res.status(403).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
      return;
    }
    res.json({ capabilities: tools.visibleTools(actor.principal).map((tool) => tool.name) });
  });

  router.get(['/:businessId/activity', '/:businessId/activity/:operationId'], async (req, res) => {
    const id = businessId.safeParse(req.params.businessId);
    const operation = z.uuid().optional().safeParse(req.params.operationId);
    if (!id.success || !operation.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    const actor = await resolveBusinessAgentActor(db, signedInUserId(req), id.data, undefined, { requireReady: false });
    if (!actor) {
      res.status(403).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
      return;
    }
    const items = await tools.activity(actor.principal, operation.data);
    if (operation.data && !items.length) {
      res.status(404).json({ code: 'NOT_FOUND' });
      return;
    }
    res.json({ items });
  });

  router.post('/:businessId/turn', async (req, res) => {
    const id = businessId.safeParse(req.params.businessId);
    const input = turnBody.safeParse(req.body);
    if (!id.success || !input.success) {
      res.status(400).json({ code: 'INVALID_REQUEST' });
      return;
    }
    const userId = signedInUserId(req);
    const actor = await resolveBusinessAgentActor(db, userId, id.data, undefined, { requireReady: false });
    if (!actor) {
      res.status(403).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
      return;
    }
    const requestKey = JSON.stringify([userId, id.data, input.data.conversation_id, input.data.request_id]);
    const admission = await admitBusinessAgentUse(db, {
      businessId: id.data,
      ownerUserId: actor.principal.businessOwnerUserId,
      generation: actor.generation,
      requestKey,
      kind: 'OWNER',
    });
    if (admission.status !== 'reserved') {
      if (admission.status === 'waiting') res.status(202).json({ code: 'BUSINESS_AGENT_WAKING' });
      else if (admission.status === 'busy') res.status(409).json({ code: 'BUSINESS_AGENT_BUSY' });
      else res.status(403).json({ code: 'BUSINESS_AGENT_UNAVAILABLE' });
      return;
    }
    const cancelled = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) cancelled.abort();
    };
    res.once('close', onClose);
    const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(businessAgentTurnDeadlineMs)]);
    const runTurn = async () => {
      if (res.destroyed) cancelled.abort();
      const heldActor = async () => {
        const current = await resolveBusinessAgentActor(db, userId, id.data);
        return current?.runtimeLeaseToken === admission.use.runtimeLeaseToken ? current : null;
      };
      const readyActor = await heldActor();
      if (!readyActor) throw new McpDomainError('FORBIDDEN', 'The business runtime changed.');
      signal.throwIfAborted();
      const result = await tools.turn(
        readyActor,
        heldActor,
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
      return result;
    };
    try {
      const result = await runTurn().finally(() =>
        releaseBusinessAgentUse(db, admission.use).catch(() => {
          console.warn('[business-agents] Could not release an owner use lease');
        }),
      );
      if (!cancelled.signal.aborted) {
        if (result.status === 'clarification' && req.get('X-Chintu-Reply-Format') !== '2') {
          res.json({ status: 'reply', reply: [result.reply, ...result.choices].join('\n'), tool_receipts: result.tool_receipts });
        } else res.json(result);
      }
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
    const actor = await resolveBusinessAgentActor(db, signedInUserId(req), id.data, undefined, {
      requireReady: false,
    });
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
