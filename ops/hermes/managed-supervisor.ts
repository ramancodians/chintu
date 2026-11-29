import { fileURLToPath } from 'node:url';
import { createPrismaClient } from '../../backend/lib/prisma';
import { createOpenRouterClient, openRouterApiKey } from '../../backend/modules/ai/openrouter-client';
import {
  linuxRuntimeConfig,
  linuxRuntimeDriver,
} from '../../backend/modules/business-agents/linux-runtime-driver';
import { startManagedBusinessAgentWorker } from '../../backend/modules/business-agents/managed-runtime-worker';

async function main() {
  const configPath = process.argv[2];
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const apiKey = openRouterApiKey();
  if (process.platform !== 'linux' || !configPath?.startsWith('/') || !databaseUrl || !apiKey)
    throw new Error(
      'Linux, an absolute supervisor config path, DATABASE_URL and OPENROUTER_API_KEY are required',
    );
  const input = Bun.file(configPath);
  if (input.size > 16 * 1024) throw new Error('Supervisor configuration is too large');
  const config = linuxRuntimeConfig.parse(await input.json());
  const launcher = fileURLToPath(new URL('./runtime/launcher.py', import.meta.url));
  const db = createPrismaClient(databaseUrl);
  let stop: (() => Promise<void>) | undefined;
  try {
    const driver = await linuxRuntimeDriver(db, createOpenRouterClient({ apiKey }), config, launcher);
    stop = await startManagedBusinessAgentWorker(db, driver, { capacity: config.capacity });
    console.log('[business-agents] Managed runtime supervisor started');
    await new Promise<void>((resolve) => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
  } finally {
    try {
      await stop?.();
    } finally {
      await db.$disconnect();
    }
  }
}

main().catch((error: unknown) => {
  // Provider credentials and filesystem configuration stay out of logs.
  console.error('[business-agents] Supervisor failed', error instanceof Error ? error.name : 'unknown');
  process.exitCode = 1;
});
