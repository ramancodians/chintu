import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { openRouterModels } from '../../config/ai-models';
import type { PrismaClient } from '../../generated/prisma/client';
import type { createOpenRouterClient } from '../ai/openrouter-client';
import { ManagedRuntimeCleanupError, type ManagedRuntimeDriver } from './managed-runtime-worker';
import { createBusinessAgentModelBroker } from './model-broker';
import type { BusinessAgentLease } from './provisioning';

const linuxPath = z.string().regex(/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/);
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const modelRoutes = JSON.stringify(
  Object.fromEntries(Object.values(openRouterModels.text).map((model) => [model, model])),
);
const journalEntry = z
  .object({
    businessId: identifier,
    ownerUserId: identifier,
    profileName: z.string().regex(/^chintu-business-[0-9a-f]{32}$/),
    profileVersion: z.number().int().positive(),
    generation: z.number().int().positive(),
    leaseToken: z.uuid(),
    leaseExpiresAt: z.iso.datetime(),
  })
  .strict();

export const linuxRuntimeConfig = z
  .object({
    journalDirectory: linuxPath,
    socketDirectory: linuxPath.max(52),
    manifestPath: z.string().regex(/^\/(?:[a-zA-Z0-9_-]+\/)+[a-zA-Z0-9_-]+\.json$/),
    image: z.string().regex(/^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[0-9a-f]{64}$/),
    capacity: z.number().int().min(1).max(128),
  })
  .strict();

type RuntimeConfig = z.infer<typeof linuxRuntimeConfig>;

async function atomicJson(path: string, value: unknown, mode: number) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export async function linuxRuntimeDriver(
  db: PrismaClient,
  openRouter: ReturnType<typeof createOpenRouterClient>,
  config: RuntimeConfig,
  launcher: string,
): Promise<ManagedRuntimeDriver> {
  if (process.platform !== 'linux') throw new Error('The managed Hermes runtime requires Linux');
  const roots = [config.journalDirectory, config.socketDirectory, dirname(config.manifestPath)];
  for (const directory of roots) {
    const info = await lstat(directory);
    const disallowedMode = directory === config.journalDirectory ? 0o077 : 0o027;
    if (
      !info.isDirectory() ||
      (await realpath(directory)) !== directory ||
      (info.mode & disallowedMode) !== 0
    )
      throw new Error('Runtime roots must be real directories with restricted access');
  }
  if (
    roots.some((root, index) =>
      roots.some(
        (other, otherIndex) => index !== otherIndex && (root === other || other.startsWith(`${root}/`)),
      ),
    )
  )
    throw new Error('Journal, socket and manifest roots must be separate');

  const commandEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|XDG_RUNTIME_DIR|DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG)$/.test(key),
    ),
  );
  const paths = (lease: BusinessAgentLease) => {
    const ipc = join(config.socketDirectory, lease.leaseToken);
    return {
      ipc,
      journal: join(config.journalDirectory, `${lease.leaseToken}.json`),
      gateway: join(ipc, 'gateway.sock'),
      model: join(ipc, 'model.sock'),
    };
  };

  async function callLauncher(
    action: 'start' | 'stop',
    lease: BusinessAgentLease,
    options?: { signal: AbortSignal; gatewayKey: string; modelKey: string },
  ) {
    const args = [
      '--instance',
      lease.leaseToken,
      '--profile',
      lease.profileName,
      '--generation',
      String(lease.generation),
    ];
    if (action === 'start')
      args.push('--image', config.image, '--ipc', paths(lease).ipc, '--model', openRouterModels.text.fast);
    const child = Bun.spawn(['python3', launcher, action, ...args], {
      env: options
        ? {
            ...commandEnvironment,
            CHINTU_HERMES_GATEWAY_KEY: options.gatewayKey,
            CHINTU_HERMES_MODEL_KEY: options.modelKey,
            CHINTU_HERMES_MODEL_ROUTES: modelRoutes,
          }
        : commandEnvironment,
      signal: options?.signal ?? AbortSignal.timeout(30_000),
      stdout: 'ignore',
      stderr: 'ignore',
    });
    if ((await child.exited) !== 0) throw new Error(`Hermes runtime ${action} failed`);
  }

  async function removeIpc(lease: BusinessAgentLease) {
    const { ipc } = paths(lease);
    const info = await lstat(ipc).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return;
    if (!info.isDirectory() || dirname(await realpath(ipc)) !== config.socketDirectory)
      throw new Error('Runtime socket directory moved');
    await rm(ipc, { recursive: true });
  }

  return {
    publish: (runtimes) => atomicJson(config.manifestPath, { runtimes }, 0o640),
    async recover(release) {
      for (const name of await readdir(config.journalDirectory)) {
        if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
        const journal = join(config.journalDirectory, name);
        const info = await lstat(journal);
        if (!info.isFile() || info.size > 4_096) throw new Error('Invalid runtime journal');
        const row = journalEntry.parse(JSON.parse(await readFile(journal, 'utf8')));
        if (name !== `${row.leaseToken}.json`) throw new Error('Runtime journal filename mismatch');
        const lease = { ...row, leaseExpiresAt: new Date(row.leaseExpiresAt) };
        await callLauncher('stop', lease);
        await removeIpc(lease);
        await release(lease);
        await unlink(journal);
      }
    },
    async start(lease, signal) {
      signal.throwIfAborted();
      journalEntry.parse({ ...lease, leaseExpiresAt: lease.leaseExpiresAt.toISOString() });
      const location = paths(lease);
      const apiKey = randomBytes(32).toString('base64url');
      const modelKey = randomBytes(32).toString('base64url');
      const endpoint = new URL('http://127.0.0.1');
      await atomicJson(location.journal, lease, 0o600);
      let broker: ReturnType<typeof Bun.serve> | undefined;
      const stop = async () => {
        broker?.stop(true);
        await callLauncher('stop', lease);
        await removeIpc(lease);
      };
      try {
        await mkdir(location.ipc, { mode: 0o770 });
        // The unprivileged container's remapped UID can use this generation mount.
        // The host parent remains inaccessible to other local users.
        await chmod(location.ipc, 0o777);
        broker = Bun.serve({
          unix: location.model,
          maxRequestBodySize: 256 * 1024,
          fetch: createBusinessAgentModelBroker({ db, lease, authToken: modelKey, openRouter }),
        });
        await chmod(location.model, 0o666);
        await callLauncher('start', lease, { signal, gatewayKey: apiKey, modelKey });
        while (!signal.aborted) {
          const response = await fetch(new URL('/health', endpoint), {
            unix: location.gateway,
            signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
            redirect: 'error',
          }).catch(() => null);
          if (response?.ok) {
            const health = (await response.json()) as { version?: unknown };
            if (typeof health?.version === 'string' && /^0\.18(?:\.|$)/.test(health.version))
              return {
                runtime: { endpoint, socketPath: location.gateway, apiKey },
                stop,
                forget: () => unlink(location.journal),
              };
          }
          await Bun.sleep(150);
        }
        throw new Error('Hermes runtime did not become healthy');
      } catch (error) {
        try {
          await stop();
          await unlink(location.journal);
        } catch {
          throw new ManagedRuntimeCleanupError('A partially started Hermes runtime needs recovery');
        }
        throw error;
      }
    },
  };
}
