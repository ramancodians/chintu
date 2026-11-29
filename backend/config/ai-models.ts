/** Chintu's model policy. Credentials belong in OPENROUTER_API_KEY. */
export const aiModelLevels = ['fast', 'balanced', 'advanced'] as const;
export type AiModelLevel = (typeof aiModelLevels)[number];

export const openRouterModels = {
  text: {
    fast: 'google/gemini-3.1-flash-lite',
    balanced: 'openai/gpt-5.4-mini',
    advanced: 'anthropic/claude-sonnet-4.6',
  },
  transcription: 'elevenlabs/scribe-v2',
  receptionTranscription: 'elevenlabs/scribe-v2',
  speech: { model: 'google/gemini-3.1-flash-tts-preview', voice: 'Charon', pcmSampleRate: 24_000 },
  image: 'google/gemini-nano-banana-2.1',
} as const;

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
