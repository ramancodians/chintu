import type { PrismaClient } from '../../generated/prisma/client';
import { runAccountedAi, type CreditAdmission } from '../ai-credits/integration';
import { isUncertainAiHttpStatus } from '../ai-credits/metering';
import { AI_CREDIT_FEATURES } from '../ai-credits/pricing';
import { McpDomainError, type JsonObject } from '../mcp/contracts';
import { ProviderError } from './adk';
import type { AiEngine } from './engine';
import type { AiRunInput, AiRunResult } from './types';

export async function runAssistantWithCredits(
  prisma: PrismaClient,
  engine: AiEngine,
  input: AiRunInput,
  admission: CreditAdmission,
  serialize: (result: AiRunResult) => JsonObject,
) {
  if (!input.businessId) {
    if (engine.model.name === 'mock') return serialize(await engine.run(input));
    throw new McpDomainError('FORBIDDEN', 'Set up a business before running the Chintu assistant.');
  }
  return runAccountedAi(prisma, {
    businessId: input.businessId,
    actorId: input.userId,
    feature: AI_CREDIT_FEATURES.ASSISTANT_TEXT,
    channel: input.channel ?? 'api',
    admission,
    source: engine.model.name === 'mock' ? 'mock' : 'live',
    request: {
      messages: input.messages, system: input.system ?? null, maxSteps: input.maxSteps ?? null,
      ...(input.modelLevel && input.modelLevel !== 'fast' ? { modelLevel: input.modelLevel } : {}),
    },
    classifyFailure: (error) =>
      error instanceof ProviderError &&
      (['timeout', 'transport_error'].includes(error.code) || isUncertainAiHttpStatus(error.status))
        ? 'uncertain'
        : 'failed',
    execute: async () => {
      const result = await engine.run(input);
      return {
        value: serialize(result),
        deliveredUnits: result.status === 'ok' && result.content.trim() ? 1 : 0,
        ...(result.runId ? { resultRef: { kind: 'assistant_run' as const, ids: [result.runId] } } : {}),
      };
    },
  });
}
