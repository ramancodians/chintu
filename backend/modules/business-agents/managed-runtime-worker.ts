import type { PrismaClient } from '../../generated/prisma/client';
import { hasNoEnabledHermesToolsets, type HermesRuntime } from './hermes-client';
import {
  claimBusinessAgent,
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
  db: Pick<PrismaClient, '$queryRaw'>,
  driver: ManagedRuntimeDriver,
  { capacity, intervalMs = 5_000 }: { capacity: number; intervalMs?: number },
) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 128) throw new RangeError('Invalid capacity');
  const stopSignal = new AbortController();
  const active = new Map<string, { lease: BusinessAgentLease; handle: ManagedBusinessRuntime }>();

  const publish = () =>
    driver.publish(
      Array.from(active.values(), ({ lease, handle }) => ({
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

  async function retire(item: { lease: BusinessAgentLease; handle: ManagedBusinessRuntime }) {
    active.delete(item.lease.profileName);
    try {
      await publish();
    } finally {
      await item.handle.stop();
      await requeueReadyBusinessAgent(db, item.lease);
      await item.handle.forget();
    }
  }

  async function poll() {
    for (const item of active.values()) {
      if (stopSignal.signal.aborted) return;
      const valid = await isReadyBusinessAgent(db, item.lease);
      if (!valid || !(await hasNoEnabledHermesToolsets(item.handle.runtime))) await retire(item);
    }
    if (active.size >= capacity || stopSignal.signal.aborted) return;
    const lease = await claimBusinessAgent(db);
    if (!lease) return;
    let handle: ManagedBusinessRuntime | undefined;
    let accepted = false;
    try {
      handle = await driver.start(lease, AbortSignal.any([stopSignal.signal, AbortSignal.timeout(45_000)]));
      if (stopSignal.signal.aborted || !(await hasNoEnabledHermesToolsets(handle.runtime))) return;
      active.set(lease.profileName, { lease, handle });
      await publish();
      accepted = await completeBusinessAgent(db, lease);
    } finally {
      if (!accepted) {
        active.delete(lease.profileName);
        try {
          await publish();
        } finally {
          try {
            await handle?.stop();
          } finally {
            await failBusinessAgent(db, lease);
          }
          await handle?.forget();
        }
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
