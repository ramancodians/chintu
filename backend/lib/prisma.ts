import { PrismaClient } from '../generated/prisma/client';
import { PrismaLibSql } from '@prisma/adapter-libsql';

/** SQLite via libSQL (works under Bun). DATABASE_URL is a file URL, e.g. `file:./dev.db`. */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaLibSql({ url: databaseUrl }),
  });
}

export type { PrismaClient };
