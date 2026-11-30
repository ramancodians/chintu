import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { aiModelLevels } from '../../config/ai-models';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import {
  creditAdmissionFromHeaders,
  sendAiCreditError,
  unwrapAiCreditFailure,
} from '../ai-credits/integration';
import { runAssistantWithCredits } from './credit-run';
import { createAiEngine, type AiEngine } from './engine';
import { ProviderError } from './adk';
import { McpDomainError } from '../mcp/contracts';
import { getAiModelAccess } from './model-access';

const messageSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: z.string().min(1).max(20_000) }),
  z.object({ role: z.literal('assistant'), content: z.string().max(20_000) }),
]);

const runSchema = z.object({
  messages: z.array(messageSchema).min(1).max(40),
  system: z.string().max(10_000).optional(),
  model_level: z.enum(aiModelLevels).optional(),
});

/** Authenticated AI endpoints. Mount at /api/ai. */
export interface AiRouterOptions {
  /** Extra per-business system context for the in-app Assistant (e.g. the Daily Memory MEMORY.md excerpt). */
  systemContext?: (businessId: string | null) => Promise<string | null>;
}

export function createAiRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  engine?: AiEngine,
  options: AiRouterOptions = {},
): Router {
  const ai = engine ?? createAiEngine({ prisma });
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      provider: ai.model.name,
      model: ai.model.model,
      tools: ai.tools.list().map((t) => t.name),
    });
  });

  router.get('/model-levels', async (req: Request, res: Response) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.json(await getAiModelAccess(prisma, user.businessId));
  });

  router.post('/run', async (req: Request, res: Response) => {
    const parsed = runSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request', issues: parsed.error.issues });
      return;
    }
    const userId = (req as UserAuthedRequest).userId;
    // Business scope is server-derived (the user's primary business), never client-supplied.
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const context = await options.systemContext?.(user.businessId).catch(() => null);
    try {
      const result = await runAssistantWithCredits(
        prisma,
        ai,
        {
          messages: context
            ? [{ role: 'system' as const, content: context }, ...parsed.data.messages]
            : parsed.data.messages,
          system: parsed.data.system,
          userId,
          businessId: user.businessId,
          modelLevel: parsed.data.model_level,
          channel: 'api',
        },
        creditAdmissionFromHeaders(req),
        (reply) => ({
          ...reply,
          usage: {
            model: reply.usage.model,
            inputTokens: reply.usage.inputTokens,
            outputTokens: reply.usage.outputTokens,
          },
        }),
      );
      res.status(result.status === 'pending' ? 202 : 200).json(result);
    } catch (err) {
      if (sendAiCreditError(res, err)) return;
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: 'Invalid credit request headers' });
        return;
      }
      const { original, receipt } = unwrapAiCreditFailure(err);
      if (original instanceof McpDomainError && original.code === 'FORBIDDEN') {
        res.status(403).json({ error: original.message, code: original.code });
        return;
      }
      if (original instanceof ProviderError) {
        res
          .status(502)
          .json({
            error: 'AI provider unavailable',
            code: original.code,
            ...(receipt ? { ai_credit: receipt } : {}),
          });
        return;
      }
      throw err;
    }
  });

  return router;
}
