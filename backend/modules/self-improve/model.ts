/**
 * The ONLY place Claude Opus 5.5 is turned into a model handle. Private to modules/self-improve (ESLint forbids
 * importing it elsewhere). Without OPENROUTER_API_KEY it returns the offline mock, like every other agent.
 */
import { selfImproveAgentModel } from '../../config/ai-models';
import { createMockModel, type ModelHandle } from '../ai/adk';
import { createOpenRouterClient, openRouterApiKey } from '../ai/openrouter-client';

export const SELF_IMPROVE_MODEL_ID = selfImproveAgentModel.model;

export function createSelfImproveModel(env: Record<string, string | undefined> = process.env): ModelHandle {
  const apiKey = openRouterApiKey(env);
  return apiKey
    ? { name: 'openrouter', model: selfImproveAgentModel.model, client: createOpenRouterClient({ apiKey }) }
    : createMockModel();
}

/** Fallback cost when OpenRouter does not report usage.cost. */
export function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  const p = selfImproveAgentModel.pricePerMillion;
  return Math.round(((inputTokens * p.input + outputTokens * p.output) / 1_000_000) * 1e6) / 1e6;
}
