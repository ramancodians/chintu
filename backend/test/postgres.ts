import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { createPrismaClient, type PrismaClient } from '../lib/prisma';

const migrations = new URL('../prisma/migrations/', import.meta.url);

export async function postgresTestDatabase() {
  const configured = process.env.CHINTU_TEST_DATABASE_URL;
  if (!configured) throw new Error('Set CHINTU_TEST_DATABASE_URL to a disposable chintu_test database.');
  const url = new URL(configured);
  if (url.pathname !== '/chintu_test') throw new Error('Expected a disposable database named chintu_test.');

  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: url.toString() });
  const clients: PrismaClient[] = [];
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);
    for (const entry of (await readdir(migrations, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.isDirectory()) {
        await admin.query(await readFile(new URL(`${entry.name}/migration.sql`, migrations), 'utf8'));
      }
    }
  } catch (error) {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
    throw error;
  }

  url.searchParams.set('options', `-c search_path=${schema}`);
  function connect() {
    const client = createPrismaClient(url.toString(), schema);
    clients.push(client);
    return client;
  }
  return {
    prisma: connect(),
    connect,
    async close() {
      try {
        await Promise.all(clients.map((client) => client.$disconnect()));
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    },
  };
}
