import { setDefaultResultOrder } from 'node:dns';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import express, { type ErrorRequestHandler } from 'express';
import { createPrismaClient } from '../lib/prisma';
import {
  businessDeletionRoleReady,
  createLocalAdminBusinessMutations,
} from '../modules/admin/business-deletion';
import { createLocalAdminUserMutations } from '../modules/admin/mutations';
import { createAuditLog } from '../modules/audit';
import { KnowledgeBaseService } from '../modules/knowledge-base/service';
import { createCallingReadBridge } from '../modules/mcp-call-bridge';
import { createHealthRouter } from '../routes/health';
import { createLocalAdminRouter, readLocalAdminToken } from '../routes/local-admin';

async function main() {
  const token = readLocalAdminToken();
  if (!token) throw new Error('CHINTU_LOCAL_ADMIN_TOKEN must contain 32–256 URL-safe characters.');
  const port = Number(process.env.PORT || 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const host = process.env.CHINTU_ADMIN_BIND_HOST || '127.0.0.1';
  const loopback = host === '127.0.0.1' || host === '::1';
  // An SSH tunnel can reach the listener on a private Docker network.
  if (!loopback && (host !== '0.0.0.0' || !existsSync('/.dockerenv'))) {
    throw new Error('Bind to loopback or run inside a private Docker network.');
  }

  let databaseUrl: URL;
  try {
    databaseUrl = new URL(process.env.DATABASE_URL ?? '');
  } catch {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URL.');
  }
  const databaseOptions = databaseUrl.searchParams.get('options');
  databaseUrl.searchParams.set(
    'options',
    [databaseOptions, '-c default_transaction_read_only=on -c statement_timeout=15000']
      .filter(Boolean)
      .join(' '),
  );
  setDefaultResultOrder('ipv4first');
  const prisma = createPrismaClient(databaseUrl.toString());
  let writer: ReturnType<typeof createPrismaClient> | undefined;
  let audit: ReturnType<typeof createAuditLog> | undefined;
  let businesses: ReturnType<typeof createLocalAdminBusinessMutations> | undefined;

  try {
    const [mode] = await prisma.$queryRaw<
      Array<{ transaction_read_only: string }>
    >`SHOW transaction_read_only`;
    if (mode?.transaction_read_only !== 'on') throw new Error('PostgreSQL must be in read-only mode.');

    const writeDatabaseUrl = process.env.CHINTU_ADMIN_WRITE_DATABASE_URL;
    if (writeDatabaseUrl) {
      const writeUrl = new URL(writeDatabaseUrl);
      if (
        !['postgres:', 'postgresql:'].includes(writeUrl.protocol) ||
        writeUrl.host !== databaseUrl.host ||
        writeUrl.pathname !== databaseUrl.pathname ||
        !writeUrl.username ||
        writeUrl.username === databaseUrl.username
      ) {
        throw new Error('Use a separate admin role on the same database.');
      }
      writer = createPrismaClient(writeUrl.toString());
      const [access] = await writer.$queryRaw<Array<{ auditing: boolean; ownerProtected: boolean }>>`
        SELECT
          has_table_privilege(current_user, 'public."AuditEvent"', 'INSERT')
          AND has_table_privilege(current_user, 'public."AuditEvent"', 'SELECT') AS auditing,
          EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'public."Business"'::regclass
              AND conname = 'Business_userId_fkey' AND confdeltype = 'r' AND convalidated
          ) AS "ownerProtected"
      `;
      if (!access?.auditing || !access.ownerProtected) {
        throw new Error('Production admin requires the audit and business ownership migrations.');
      }
      audit = createAuditLog(writer);
      if (await businessDeletionRoleReady(writer)) {
        businesses = createLocalAdminBusinessMutations(writer, {
          protectedBusinessIds: process.env.CHINTU_ADMIN_PROTECTED_BUSINESS_IDS?.split(',').map((id) =>
            id.trim(),
          ),
        });
      }
    }

    const app = express();
    app.disable('x-powered-by');
    const knowledgeBase = new KnowledgeBaseService(prisma, { get: async () => null });
    const callingBridge = createCallingReadBridge();
    app.use('/api/health', createHealthRouter(prisma));
    app.use(
      '/api/local-admin',
      createLocalAdminRouter(prisma, knowledgeBase, token, callingBridge?.getCallSummary, {
        readOnly: true,
        requireLoopback: loopback,
        audit,
        mutations: writer
          ? { users: createLocalAdminUserMutations(writer), businesses, notes: true }
          : undefined,
      }),
    );
    const handleError: ErrorRequestHandler = (error, _req, res, next) => {
      if (res.headersSent) {
        next(error);
        return;
      }
      console.error('[local-prod-admin] Request failed.', { type: error?.name ?? 'unknown' });
      res.status(500).json({ error: 'The production admin request could not be completed.' });
    };
    app.use(handleError);

    const server = app.listen(port, host);
    await once(server, 'listening');
    console.log(
      `[local-prod-admin] ${writer ? 'Scoped management' : 'Read-only'} API listening on ${host}:${port}.`,
    );

    const shutdown = () => {
      server.close(() => {
        void Promise.resolve(audit?.flush())
          .finally(() => Promise.all([prisma.$disconnect(), writer?.$disconnect()]))
          .catch(() => {
            process.exitCode = 1;
          });
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch {
    await Promise.all([prisma.$disconnect(), writer?.$disconnect()]);
    throw new Error(
      'Unable to start the production admin API. Check the database connection and listen port.',
    );
  }
}

main().catch((error) => {
  console.error('[local-prod-admin]', error.message);
  process.exitCode = 1;
});
