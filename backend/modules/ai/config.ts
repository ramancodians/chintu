/**
 * AI model configuration: Gemini through Google ADK (`@google/adk`) with a Gemini API key. Hardcoded on purpose
 * (no env sprawl). The only env inputs are GEMINI_API_KEY (turns Gemini on) and the optional AI_MODEL override.
 */

/**
 * Gemini 3.8 Flash: Google's current Flash model ("most intelligent Flash model … for autonomous agents"). Supports
 * function calling and Grounding with Google Search. Same id on the Gemini API and Vertex AI. Sources:
 * ai.google.dev/gemini-api/docs/pricing and docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini/3-8-flash
 * (checked 2026-11-20).
 */
export const DEFAULT_MODEL = 'gemini-3.8-flash';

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
