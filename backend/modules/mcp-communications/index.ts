import type { PrismaClient } from '../../generated/prisma/client';
import type { McpModuleContribution } from '../mcp/contracts';
import { createCallingContribution } from './calling';
import { createCampaignContribution, runCampaignDelivery } from './campaign';
import { campaignCapability } from './campaign-meta';
import type { CommunicationsOptions } from './context';
import { directMessageWorkerEnabled, messageDeliveryTool, runMessageDelivery } from './delivery';
import { createInboxContribution } from './inbox';
import { createRetentionContribution } from './retention';
import { createWorkflowContribution, runWorkflowTasks, workflowWorkerEnabled } from './workflows';

export type { CallingReadiness, CommunicationsOptions } from './context';
export { guardDirectMessageContribution } from './direct-message';
export { conversationWorkStatus } from './inbox';

export function createCommunicationsMcp(options: CommunicationsOptions): Required<McpModuleContribution> {
  const contributions = [
    createInboxContribution(options),
    createCallingContribution(options),
    createRetentionContribution(options),
    createWorkflowContribution(),
    createCampaignContribution(options),
  ];
  return {
    mcpTools: [messageDeliveryTool, ...contributions.flatMap((contribution) => contribution.mcpTools)],
    mcpOperations: contributions.flatMap((contribution) => contribution.mcpOperations),
  };
}

export function startCommunicationsWorkers(
  prisma: PrismaClient,
  options: CommunicationsOptions,
): () => Promise<void> {
  const stops: (() => Promise<void>)[] = [];
  if (directMessageWorkerEnabled())
    stops.push(startWorker('direct_message', 2_000, () => runMessageDelivery(prisma, options)));
  if (campaignCapability(options))
    stops.push(startWorker('campaign', 5_000, () => runCampaignDelivery(prisma, options)));
  if (workflowWorkerEnabled()) stops.push(startWorker('workflow', 60_000, () => runWorkflowTasks(prisma)));
  return async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
}

function startWorker(name: string, intervalMs: number, work: () => Promise<void>) {
  let active: Promise<void> | undefined;
  const tick = () => {
    if (active) return;
    active = work()
      .catch((error: unknown) => {
        const code =
          error && typeof error === 'object' && 'code' in error ? error.code : 'TEMPORARILY_UNAVAILABLE';
        console.warn('[communications] worker tick deferred', { name, code });
      })
      .finally(() => {
        active = undefined;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
