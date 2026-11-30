import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import type { HermesRuntime } from './hermes-client';
import type { BusinessReceptionRoute } from './reception-route';

const maxManifestBytes = 64 * 1024;
const maxRuntimeBindings = 128;
const runtimeBinding = z
  .object({
    profileName: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    generation: z.number().int().positive(),
    apiKey: z
      .string()
      .min(1)
      .max(4_096)
      .regex(/^[\x21-\x7e]+$/),
  })
  .strict();
const runtimeEntry = z.union([
  runtimeBinding.extend({
    lane: z.literal('workspace').default('workspace'),
    url: z.string().min(1).max(2_048),
  }),
  runtimeBinding.extend({
    lane: z.enum(['workspace', 'customer']),
    socketPath: z
      .string()
      .regex(/^\/(?:[a-zA-Z0-9_-]+\/)+gateway\.sock$/)
      .max(103),
  }),
]);
const manifest = z.object({ runtimes: z.array(runtimeEntry).max(maxRuntimeBindings * 2) }).strict();
const originUrl = /^https?:\/\/[^/?#\\@%\s]+\/?$/i;
const loopbackHttpUrl = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/i;
type RuntimeBinding = Pick<BusinessReceptionRoute, 'profileName' | 'generation'>;
type RuntimeLane = 'workspace' | 'customer';
type RuntimeDirectoryEntry = RuntimeBinding & HermesRuntime & { lane: RuntimeLane };

const profileBinding = ({ profileName, generation }: RuntimeBinding) => `${profileName}:${generation}`;

async function readManifest(filePath: string): Promise<unknown> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxManifestBytes) return null;

    // One extra byte lets the limit hold even if the opened file grows.
    const buffer = Buffer.alloc(maxManifestBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxManifestBytes) return null;
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)));
  } finally {
    await file.close();
  }
}

/** Resolve owner and customer runtimes from the operator-owned manifest. */
export function businessHermesRuntimeDirectory(filePath: string) {
  async function readEntries(): Promise<RuntimeDirectoryEntry[]> {
    try {
      const parsed = manifest.safeParse(await readManifest(filePath));
      if (!parsed.success) return [];

      const bindings = new Set<string>();
      const profiles = new Set<string>();
      const managedWorkspaces = new Set<string>();
      const locations = new Set<string>();
      const keys = new Set<string>();
      const entries: RuntimeDirectoryEntry[] = [];
      for (const entry of parsed.data.runtimes) {
        let transport: Pick<HermesRuntime, 'endpoint' | 'socketPath'>;
        if ('socketPath' in entry) {
          transport = { endpoint: new URL('http://127.0.0.1'), socketPath: entry.socketPath };
        } else {
          if (!originUrl.test(entry.url)) return [];
          const endpoint = new URL(entry.url);
          if (endpoint.protocol !== 'https:' && !loopbackHttpUrl.test(entry.url)) return [];
          transport = { endpoint };
        }

        const profile = profileBinding(entry);
        const binding = `${profile}:${entry.lane}`;
        const location = transport.socketPath ?? transport.endpoint.origin;
        if (bindings.has(binding) || locations.has(location) || keys.has(entry.apiKey)) return [];

        bindings.add(binding);
        profiles.add(profile);
        locations.add(location);
        keys.add(entry.apiKey);
        if (entry.lane === 'workspace' && transport.socketPath) managedWorkspaces.add(profile);
        entries.push({
          profileName: entry.profileName,
          generation: entry.generation,
          lane: entry.lane,
          ...transport,
          apiKey: entry.apiKey,
        });
      }
      if (
        profiles.size > maxRuntimeBindings ||
        entries.some((entry) => entry.lane === 'customer' && !managedWorkspaces.has(profileBinding(entry)))
      ) {
        return [];
      }
      return entries;
    } catch {
      return [];
    }
  }

  async function resolveLane(
    { profileName, generation }: RuntimeBinding,
    lane: RuntimeLane,
  ): Promise<HermesRuntime | null> {
    const entry = (await readEntries()).find(
      (item) => item.profileName === profileName && item.generation === generation && item.lane === lane,
    );
    if (!entry) return null;
    const { endpoint, apiKey, socketPath } = entry;
    return { endpoint, apiKey, ...(socketPath ? { socketPath } : {}) };
  }

  return {
    resolve(profile: RuntimeBinding) {
      return resolveLane(profile, 'workspace');
    },
    resolveCustomer(profile: RuntimeBinding) {
      return resolveLane(profile, 'customer');
    },
    async list(): Promise<RuntimeBinding[]> {
      // The application only claims operator-supplied HTTP pilots. The host supervisor owns socket-backed leases.
      return (await readEntries())
        .filter((entry) => entry.lane === 'workspace' && !entry.socketPath)
        .map(({ profileName, generation }) => ({ profileName, generation }));
    },
  };
}
