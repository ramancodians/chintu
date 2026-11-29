import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import type { HermesRuntime } from './hermes-client';
import type { BusinessReceptionRoute } from './reception-route';

const maxManifestBytes = 64 * 1024;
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
  runtimeBinding.extend({ url: z.string().min(1).max(2_048) }),
  runtimeBinding.extend({
    socketPath: z
      .string()
      .regex(/^\/(?:[a-zA-Z0-9_-]+\/)+gateway\.sock$/)
      .max(103),
  }),
]);
const manifest = z.object({ runtimes: z.array(runtimeEntry).max(128) }).strict();
const originUrl = /^https?:\/\/[^/?#\\@%\s]+\/?$/i;
const loopbackHttpUrl = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/i;
type RuntimeBinding = Pick<BusinessReceptionRoute, 'profileName' | 'generation'>;
type RuntimeDirectoryEntry = RuntimeBinding & HermesRuntime;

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

/** Resolve current call bindings from an operator-owned pilot manifest. */
export function businessHermesRuntimeDirectory(filePath: string) {
  async function readEntries(): Promise<RuntimeDirectoryEntry[]> {
    try {
      const parsed = manifest.safeParse(await readManifest(filePath));
      if (!parsed.success) return [];

      const bindings = new Set<string>();
      const origins = new Set<string>();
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

        const binding = `${entry.profileName}:${entry.generation}`;
        const location = transport.socketPath ?? transport.endpoint.origin;
        if (bindings.has(binding) || origins.has(location) || keys.has(entry.apiKey)) return [];

        bindings.add(binding);
        origins.add(location);
        keys.add(entry.apiKey);
        entries.push({
          profileName: entry.profileName,
          generation: entry.generation,
          ...transport,
          apiKey: entry.apiKey,
        });
      }
      return entries;
    } catch {
      return [];
    }
  }

  return {
    async resolve({ profileName, generation }: RuntimeBinding): Promise<HermesRuntime | null> {
      const entry = (await readEntries()).find(
        (item) => item.profileName === profileName && item.generation === generation,
      );
      if (!entry) return null;
      const { endpoint, apiKey, socketPath } = entry;
      return { endpoint, apiKey, ...(socketPath ? { socketPath } : {}) };
    },
    async list(): Promise<RuntimeBinding[]> {
      // The application only claims operator-supplied HTTP pilots. The host supervisor owns socket-backed leases.
      return (await readEntries())
        .filter((entry) => !entry.socketPath)
        .map(({ profileName, generation }) => ({ profileName, generation }));
    },
  };
}
