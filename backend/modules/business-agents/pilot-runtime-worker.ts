import type { PrismaClient } from '../../generated/prisma/client';
import { hasNoEnabledHermesToolsets, sameHermesRuntime, type HermesRuntime } from './hermes-client';
import { claimBusinessAgent, completeBusinessAgent, failBusinessAgent } from './provisioning';
import type { BusinessReceptionRoute } from './reception-route';

type Profile = Pick<BusinessReceptionRoute, 'profileName' | 'generation'>;

export function startBusinessAgentPilotWorker(
  db: Pick<PrismaClient, '$queryRaw'>,
  directory: {
    list(): Promise<Profile[]>;
    resolve(profile: Profile): Promise<HermesRuntime | null>;
  },
) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: Promise<void>;

  async function poll() {
    for (const profile of await directory.list()) {
      if (stopped) break;
      const runtime = await directory.resolve(profile);
      if (!runtime || runtime.socketPath || stopped) continue;
      const lease = await claimBusinessAgent(db, { profile });
      if (!lease) continue;
      const resolved = await directory.resolve(profile);
      const ready =
        sameHermesRuntime(runtime, resolved) && !stopped && (await hasNoEnabledHermesToolsets(runtime));
      const currentRuntime = ready && !stopped ? await directory.resolve(profile) : null;
      if (!stopped && sameHermesRuntime(runtime, currentRuntime)) await completeBusinessAgent(db, lease);
      else await failBusinessAgent(db, lease);
    }
  }

  function tick() {
    current = poll()
      .catch(() => console.warn('[business-agents] Pilot runtime reconciliation failed'))
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(tick, 5_000);
          timer.unref();
        }
      });
  }

  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await current;
  };
}
