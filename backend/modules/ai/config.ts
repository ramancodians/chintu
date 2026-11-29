/**
 * AI model configuration. Every agent LLM in chintu is DeepSeek v4.1 Flash through OpenRouter's OpenAI-compatible
 * chat completions API, routed to the cheapest provider that supports tool calling. Hardcoded on purpose (no env
 * sprawl). The only env inputs are OPENROUTER_API_KEY (turns the live model on) and the optional AI_MODEL override.
 * Gemini stays only for TTS clip synthesis (audio-maker) and Nano Banana image generation (image-maker).
 */

/** Latest DeepSeek Flash on OpenRouter (1M context, tools). Checked via /api/v1/models on 2026-11-29. */
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash';

export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';

/** Always the cheapest provider that supports every parameter we send (tools included). */
export const OPENROUTER_PROVIDER_ROUTING = { sort: 'price', require_parameters: true } as const;

/** Per model call. */
export const MODEL_TIMEOUT_MS = 120_000;

interface PriceWindow {
  /** First day (UTC, inclusive) this price applies; omit for "always". */
  from?: string;
  /** USD per 1M tokens. */
  input: number;
  cachedInput: number;
  /** Response and reasoning (thinking) tokens. */
  output: number;
}

/**
 * Fallback prices, used only when OpenRouter does not return `usage.cost` (it normally does: we send
 * `usage: { include: true }`). DeepSeek v4.1 Flash at the cheapest provider on 2026-11-29 (Baidu): $0.0507 in /
 * $0.2028 out per 1M tokens; no separate cached rate published, so cached input is billed as input. Models missing
 * here get costUsd = null.
 */
export const MODEL_PRICES: Record<string, PriceWindow[]> = {
  'deepseek/deepseek-v4.1-flash': [{ input: 0.0507, cachedInput: 0.0507, output: 0.2028 }],
};

export interface TokenCounts {
  /** All prompt tokens, including cached ones and tool-use prompt tokens. */
  input: number;
  cachedInput: number;
  /** Completion + reasoning tokens. */
  output: number;
}

/** USD cost for one call, or undefined when the model has no price entry. */
export function computeCostUsd(
  model: string,
  tokens: TokenCounts,
  at: Date = new Date(),
): number | undefined {
  const windows = MODEL_PRICES[model];
  if (!windows) return undefined;
  const day = at.toISOString().slice(0, 10);
  const price = [...windows].reverse().find((w) => !w.from || w.from <= day);
  if (!price) return undefined;
  const cached = Math.min(tokens.cachedInput, tokens.input);
  const usd =
    ((tokens.input - cached) * price.input + cached * price.cachedInput + tokens.output * price.output) /
    1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}
