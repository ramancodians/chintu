import type { PrismaClient } from '../../generated/prisma/client';
import { createModelFromEnv, ProviderError, type AiRunResult } from '../ai';
import { runAccountedAi, type CreditAdmission } from '../ai-credits/integration';
import { isUncertainAiHttpStatus } from '../ai-credits/metering';
import { AI_CREDIT_FEATURES } from '../ai-credits/pricing';
import type { JsonObject } from '../mcp/contracts';
import {
  AudioMakerError,
  findReusableClip,
  makeClip,
  MAX_AUDIO_JOB_CLIPS,
  runAudioMakerAgent,
  type MakeClipInput,
} from './service';

interface AudioCreditContext {
  businessId: string;
  actorId: string;
  channel: 'mcp' | 'web';
  admission: CreditAdmission;
}

function classifyFailure(error: unknown) {
  if (error instanceof AudioMakerError && error.uncertain) return 'uncertain';
  if (
    error instanceof ProviderError &&
    (['timeout', 'transport_error'].includes(error.code) || isUncertainAiHttpStatus(error.status))
  )
    return 'uncertain';
  return 'failed';
}

export function makeAudioWithCredits(
  prisma: PrismaClient,
  context: AudioCreditContext,
  input: MakeClipInput,
  serialize: (result: Awaited<ReturnType<typeof makeClip>>) => JsonObject,
) {
  const { businessId } = context;
  return runAccountedAi(prisma, {
    ...context,
    feature: AI_CREDIT_FEATURES.IVR_AUDIO,
    request: { kind: 'clip', input },
    classifyFailure,
    useCached: async () => {
      const clip = await findReusableClip(businessId, input);
      return clip ? serialize({ clip, reused: true }) : null;
    },
    execute: async () => {
      const result = await makeClip(businessId, input);
      return {
        value: serialize(result),
        deliveredUnits: result.reused ? 0 : 1,
        completed: true,
        resultRef: { kind: 'audio_batch', ids: [result.clip.id] },
      };
    },
  });
}

export function runAudioAgentWithCredits(
  prisma: PrismaClient,
  context: AudioCreditContext,
  input: { brief: string; maxClips?: number },
  serialize: (result: AiRunResult) => Promise<JsonObject>,
) {
  const { actorId, businessId, channel } = context;
  const maxClips = input.maxClips ?? MAX_AUDIO_JOB_CLIPS;
  return runAccountedAi(prisma, {
    ...context,
    feature: AI_CREDIT_FEATURES.IVR_AUDIO,
    requestedUnits: maxClips,
    request: { kind: 'agent', brief: input.brief, maxClips },
    source: createModelFromEnv().name === 'mock' ? 'mock' : 'live',
    classifyFailure,
    execute: async () => {
      const ids: string[] = [];
      const result = await runAudioMakerAgent(prisma, {
        userId: actorId,
        businessId,
        channel: channel === 'mcp' ? 'mcp' : 'audio-maker',
        brief: input.brief,
        maxClips,
        onGenerated: (id) => ids.push(id),
      });
      return {
        value: await serialize(result),
        deliveredUnits: ids.length,
        completed: result.status === 'ok',
        ...(ids.length ? { resultRef: { kind: 'audio_batch' as const, ids } } : {}),
      };
    },
  });
}
