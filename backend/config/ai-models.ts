/** Chintu's model policy. Credentials belong in OPENROUTER_API_KEY. */
export const aiModelLevels = ['fast', 'balanced', 'advanced'] as const;
export type AiModelLevel = (typeof aiModelLevels)[number];

export const openRouterModels = {
  // Raman 2026-11-29: every text agent LLM runs on DeepSeek v4.1 Flash (cheapest tool-capable provider).
  // `balanced` / `advanced` are paid AI-plan upgrades only; with no plan every agent runs on `fast`.
  text: {
    fast: 'deepseek/deepseek-v4.1-flash',
    balanced: 'openai/gpt-5.4-mini',
    advanced: 'anthropic/claude-sonnet-4.6',
  },
  // The live phone reception conversation is a realtime voice path and stays on Gemini Flash-Lite.
  voice: 'google/gemini-3.1-flash-lite',
  transcription: 'elevenlabs/scribe-v2',
  receptionTranscription: 'elevenlabs/scribe-v2',
  speech: { model: 'google/gemini-3.1-flash-tts-preview', voice: 'Charon', pcmSampleRate: 24_000 },
  receptionSpeechFallback: { model: 'google/gemini-3.8-flash-lite-tts', provider: 'google-ai-studio' },
  image: 'google/gemini-nano-banana-2.1',
} as const;

/**
 * Raman 2026-11-30: the ONE exception to the DeepSeek rule. Claude Opus 5.5 runs only the nightly Self-Improving
 * Agent (`modules/self-improve`). Deliberately outside `openRouterModels.text`, AI-plan levels and `aiAgents`, so no
 * level/plan lookup can select it; ESLint (`no-restricted-imports`) forbids importing it outside modules/self-improve.
 * Prices (USD per 1M tokens) are a fallback when OpenRouter omits usage.cost; checked on openrouter.ai 2026-11-30.
 */
export const selfImproveAgentModel = {
  model: 'anthropic/claude-opus-5.5',
  pricePerMillion: { input: 4, output: 20 },
} as const;

/** OpenRouter provider routing for text agents: always the cheapest provider that supports every sent parameter. */
export const textProviderRouting = { sort: 'price' } as const;

export const aiAgents = {
  assistant: { level: 'fast', maximumSteps: 8 },
  businessProfile: { level: 'fast', maximumSteps: 3 },
  reception: { level: 'fast', maximumSteps: 2 },
  recordingSummary: { level: 'fast', maximumSteps: 1 },
} as const satisfies Record<string, { level: AiModelLevel; maximumSteps: number }>;

export const aiSubscriptionPlans = {
  ai_starter: { label: 'AI Starter', maximumLevel: 'fast' },
  ai_plus: { label: 'AI Plus', maximumLevel: 'balanced' },
  ai_pro: { label: 'AI Pro', maximumLevel: 'advanced' },
} as const satisfies Record<string, { label: string; maximumLevel: AiModelLevel }>;

export const receptionTranscriptionWorkspace = {
  development: 'chintu-local-capability',
  staging: null,
  production: null,
} as const;

export function availableModelLevels(planId: string | null) {
  const plan =
    planId && Object.hasOwn(aiSubscriptionPlans, planId)
      ? aiSubscriptionPlans[planId as keyof typeof aiSubscriptionPlans]
      : undefined;
  const maximum = plan?.maximumLevel ?? 'fast';
  return aiModelLevels.slice(0, aiModelLevels.indexOf(maximum) + 1);
}
