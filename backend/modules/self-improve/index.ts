import { activeBusinessIds } from './inputs';
import { startSelfImproveScheduler, stopSelfImproveScheduler } from './scheduler';
import { SELF_IMPROVE_CONFIG } from './config';
import {
  configureSelfImprove,
  runSelfImprovement,
  SelfImproveError,
  spentTodayUsd,
  type SelfImproveRuntime,
} from './service';

export { createSelfImproveRouter } from './router';
export { SELF_IMPROVE_CONFIG, SELF_IMPROVE_PATHS, SELF_IMPROVE_THREAD_PREFIX } from './config';
export { SELF_IMPROVE_SYSTEM_PROMPT } from './prompt';
/** Display only (dev catalog). The model handle itself never leaves this module. */
export { SELF_IMPROVE_MODEL_ID } from './model';
export { readSkillsForPrompt, runSelfImprovement, configureSelfImprove } from './service';

/** Configure the runtime and start the nightly 04:00 IST BullMQ sweep. Returns a stop function. */
export async function startSelfImprove(options: SelfImproveRuntime & { redisUrl?: string }) {
  configureSelfImprove(options);
  const redisUrl = options.redisUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  try {
    await startSelfImproveScheduler({
      redisUrl,
      activeBusinessIds: () => activeBusinessIds(options.prisma),
      budgetLeft: async () => (await spentTodayUsd(options.prisma)) < SELF_IMPROVE_CONFIG.dailyBudgetUsd,
      run: async (businessId) => {
        try {
          await runSelfImprovement(businessId, { trigger: 'schedule' });
        } catch (error) {
          if (!(error instanceof SelfImproveError)) throw error;
          console.warn('[self-improve] skipped', businessId, error.message);
        }
      },
    });
  } catch (error) {
    console.warn('[self-improve] scheduler failed to start', error instanceof Error ? error.message : error);
  }
  return stopSelfImproveScheduler;
}
