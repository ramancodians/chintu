/**
 * Read-only calling diagnostics for a deployed environment: which calling settings are present (never values),
 * the provider that will be used, the public base URL Plivo calls back, and the latest calls with their events.
 *   bun scripts/calling-diagnostics.ts [--limit 5]
 */
import { parseArgs } from 'node:util';
import { createPrismaClient } from '../lib/prisma';
import { resolveMcpConfig } from '../modules/mcp/config';
import { defaultProviderName } from '../modules/calling/providers';

const { values } = parseArgs({ options: { limit: { type: 'string', default: '5' } } });
const limit = Math.min(Math.max(Number(values.limit) || 5, 1), 20);

const present = (name: string) => (process.env[name]?.trim() ? 'set' : 'MISSING');
const settings = Object.fromEntries(
  [
    'CALLING_PROVIDER',
    'PLIVO_AUTH_ID',
    'PLIVO_AUTH_TOKEN',
    'GEMINI_API_KEY',
    'D10_MCP_BASE_URL',
    'APP_URL',
    'CALLING_CALLER_ID',
  ].map((name) => [name, present(name)]),
);
let baseUrl: string;
try {
  baseUrl = resolveMcpConfig().baseUrl;
} catch (error) {
  baseUrl = `ERROR: ${error instanceof Error ? error.message : String(error)}`;
}

const prisma = createPrismaClient(process.env.DATABASE_URL ?? '');
try {
  const calls = await prisma.call.findMany({
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: { events: { orderBy: { occurredAt: 'asc' }, select: { type: true, occurredAt: true } } },
  });
  const numbers = await prisma.businessPhoneNumber.findMany({
    select: { businessId: true, phoneNumber: true, status: true },
  });
  console.log(
    JSON.stringify(
      {
        settings,
        provider: process.env.CALLING_PROVIDER?.trim() || `${defaultProviderName()} (default)`,
        publicBaseUrl: baseUrl,
        numbers,
        recentCalls: calls.map((c) => ({
          id: c.id,
          createdAt: c.createdAt,
          provider: c.provider,
          from: c.fromNumber,
          to: c.toNumber ? `${c.toNumber.slice(0, 5)}…${c.toNumber.slice(-3)}` : null,
          status: c.status,
          providerStatus: c.providerStatus,
          providerCallId: c.providerCallId,
          failureReason: c.failureReason,
          disconnectReason: c.disconnectReason,
          durationSeconds: c.durationSeconds,
          events: c.events.map((e) => `${e.occurredAt.toISOString()} ${e.type}`),
        })),
      },
      null,
      2,
    ),
  );
} finally {
  await prisma.$disconnect();
}
