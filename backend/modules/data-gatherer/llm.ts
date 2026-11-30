/**
 * Text LLM for the Data Gatherer: the shared agent model (DeepSeek v4.1 Flash via OpenRouter, provider sort = price,
 * from config/ai-models.ts through modules/ai/adk.ts). Without OPENROUTER_API_KEY the caller's deterministic fallback
 * is used, so the agent still works offline (with plainer wording).
 */
import { createModelFromEnv, generateText } from '../ai/adk';
import { DATA_GATHERER_SYSTEM_PROMPT } from './prompt';

export interface LlmResult {
  text: string;
  costUsd: number;
  model: string;
  /** True when no real model ran (offline) or the call failed; `text` is then the fallback. */
  fallback: boolean;
}

export async function askGatherer(
  prompt: string,
  fallback: () => string,
  maxTokens = 600,
): Promise<LlmResult> {
  const model = createModelFromEnv();
  if (model.name === 'mock')
    return { text: fallback(), costUsd: 0, model: 'offline-fallback', fallback: true };
  try {
    const result = await generateText({
      model,
      system: DATA_GATHERER_SYSTEM_PROMPT,
      prompt,
      maxTokens,
      signal: AbortSignal.timeout(20_000),
    });
    const text = result.text.trim();
    if (!text) throw new Error('empty');
    return { text, costUsd: result.costUsd ?? 0, model: result.model, fallback: false };
  } catch (error) {
    console.warn(
      '[data-gatherer] LLM failed, using fallback',
      error instanceof Error ? error.message : error,
    );
    return { text: fallback(), costUsd: 0, model: 'offline-fallback', fallback: true };
  }
}

/** First JSON object in a model reply (tolerates code fences / prose around it). */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
