/**
 * AI runtime configuration. Model ids live in `backend/config/ai-models.ts`: every text agent runs on DeepSeek v4.1
 * Flash through OpenRouter (`OPENROUTER_API_KEY`), routed to the cheapest provider. Hardcoded on purpose (no env
 * sprawl). The Gemini entries below remain for the ADK path (offline tests and injected Gemini models).
 */
import { openRouterModels } from '../../config/ai-models';

/** Default text agent model (DeepSeek v4.1 Flash via OpenRouter). */
export const DEFAULT_MODEL: string = openRouterModels.text.fast;

/** Per model call. */
export const MODEL_TIMEOUT_MS = 120_000;

/**
 * Gemini 3.8 Flash accepts LOW | MEDIUM (default) | HIGH. LOW keeps tool loops and extraction fast and cheap;
 * thinking tokens are billed as output.
 */
export const THINKING_LEVEL = 'LOW' as const;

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
 * Gemini API paid-tier prices from ai.google.dev/gemini-api/docs/pricing (checked 2026-11-20; identical to Vertex AI
 * global PayGo). Gemini 3.8 Flash has introductory pricing through 2026-12-31. Newest window last. Models missing
 * here get costUsd = null. The free tier costs nothing but does not include Google Search grounding; on the paid
 * tier grounding is billed separately (5,000 search requests/month free across Gemini 3+, then per request) and is
 * not included here.
 */
export const MODEL_PRICES: Record<string, PriceWindow[]> = {
  // Fallback only: OpenRouter normally returns usage.cost. Cheapest provider on 2026-11-29: $0.0507 in / $0.2028 out.
  'deepseek/deepseek-v4.1-flash': [{ input: 0.0507, cachedInput: 0.0507, output: 0.2028 }],
  'gemini-3.8-flash': [
    { input: 0.75, cachedInput: 0.075, output: 3.75 },
    { from: '2027-01-01', input: 1.5, cachedInput: 0.15, output: 7.5 },
  ],
};

export interface TokenCounts {
  /** All prompt tokens, including cached ones and tool-use prompt tokens. */
  input: number;
  cachedInput: number;
  /** Candidate + thinking tokens. */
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
