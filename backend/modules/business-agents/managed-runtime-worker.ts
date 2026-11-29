import type { PrismaClient } from '../../generated/prisma/client';
import { hasNoEnabledHermesToolsets, type HermesRuntime } from './hermes-client';
import {
  claimManagedBusinessAgent,
  completeBusinessAgent,
  failBusinessAgent,
  isReadyBusinessAgent,
  requeueReadyBusinessAgent,
  type BusinessAgentLease,
} from './provisioning';

export interface ManagedBusinessRuntime {
  runtime: HermesRuntime & { socketPath: string };
  stop(): Promise<void>;
  forget(): Promise<void>;
}

export class ManagedRuntimeCleanupError extends Error {}

export interface ManagedRuntimeDriver {
  /** Retire previous instances owned by this supervisor before publishing new entries. */
  recover(release: (lease: BusinessAgentLease) => Promise<void>): Promise<void>;
  start(lease: BusinessAgentLease, signal: AbortSignal): Promise<ManagedBusinessRuntime>;
  publish(
    entries: ReadonlyArray<{
      profileName: string;
      generation: number;
      socketPath: string;
      apiKey: string;
    }>,
  ): Promise<void>;
}

/**
 * Only the dedicated supervisor runs this worker. The public application sees
 * the published socket directory and has no permission to launch a runtime.
 */
export async function startManagedBusinessAgentWorker(
  db: Pick<PrismaClient, '$queryRaw' | '$transaction'>,
  driver: ManagedRuntimeDriver,
  { capacity, intervalMs = 5_000 }: { capacity: number; intervalMs?: number },
) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 128) throw new RangeError('Invalid capacity');
  const stopSignal = new AbortController();
  type Entry = { lease: BusinessAgentLease; handle: ManagedBusinessRuntime; draining: boolean };
  const active = new Map<string, Entry>();
  let restartRequired = false;

  const publish = () =>
    driver.publish(
      Array.from(active.values())
        .filter(({ draining }) => !draining)
        .map(({ lease, handle }) => ({
          profileName: lease.profileName,
          generation: lease.generation,
          socketPath: handle.runtime.socketPath,
          apiKey: handle.runtime.apiKey,
        })),
    );

  await publish();
  await driver.recover(async (lease) => {
    await requeueReadyBusinessAgent(db, lease);
    await failBusinessAgent(db, lease);
  });

  async function retire(item: Entry) {
    // An unlisted runtime still occupies a warm slot until its process has stopped.
    item.draining = true;
    try {
      await publish();
    } finally {
      await item.handle.stop();
      await requeueReadyBusinessAgent(db, item.lease);
      await failBusinessAgent(db, item.lease);
      await item.handle.forget();
      active.delete(item.lease.profileName);
    }
  }

  async function poll() {
    for (const item of active.values()) {
      if (stopSignal.signal.aborted) return;
      if (item.draining) {
        await retire(item);
        continue;
      }
      const valid = await isReadyBusinessAgent(db, item.lease);
      if (!valid || !(await hasNoEnabledHermesToolsets(item.handle.runtime))) await retire(item);
    }
    if (stopSignal.signal.aborted || restartRequired) return;
    const evictionCandidates =
      active.size >= capacity ? Array.from(active.values(), ({ lease }) => lease) : undefined;
    const work = await claimManagedBusinessAgent(db, evictionCandidates);
    if (!work) return;
    const { lease, victim } = work;
    let handle: ManagedBusinessRuntime | undefined;
    let accepted = false;
    try {
      if (victim) {
        const item = active.get(victim.profileName);
        if (!item) throw new Error('Managed eviction must retire a local runtime');
        await retire(item);
      }
      if (stopSignal.signal.aborted) return;
      handle = await driver.start(lease, AbortSignal.any([stopSignal.signal, AbortSignal.timeout(45_000)]));
      if (stopSignal.signal.aborted || !(await hasNoEnabledHermesToolsets(handle.runtime))) return;
      active.set(lease.profileName, { lease, handle, draining: false });
      await publish();
      accepted = await completeBusinessAgent(db, lease);
    } catch (error) {
      if (error instanceof ManagedRuntimeCleanupError) restartRequired = true;
      throw error;
    } finally {
      if (!accepted) {
        if (handle) {
          const entry = { lease, handle, draining: true };
          active.set(lease.profileName, entry);
          await retire(entry);
        } else await failBusinessAgent(db, lease);
      }
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void>;
  function tick() {
    running = poll()
      .catch(() => console.warn('[business-agents] Managed runtime reconciliation failed'))
      .finally(() => {
        if (!stopSignal.signal.aborted) timer = setTimeout(tick, intervalMs);
      });
  }
  tick();
  return async () => {
    stopSignal.abort();
    clearTimeout(timer);
    await running;
    let failure = false;
    for (const item of active.values()) {
      await retire(item).catch(() => {
        failure = true;
      });
    }
    if (failure) throw new Error('One or more managed runtimes could not be retired');
  };
}
