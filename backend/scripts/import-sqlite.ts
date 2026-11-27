import { Database } from 'bun:sqlite';
import { Client } from 'pg';

type Column = { table_name: string; column_name: string; data_type: string };
const baseline = '20261127223000_postgresql_baseline';
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const tableName = (table: string) => `public.${quote(table)}`;

function convert(value: unknown, column: Column): unknown {
  if (value == null) return null;
  switch (column.data_type) {
    case 'boolean':
      if (value === 1n || value === 0n) return value === 1n;
      throw new Error('Invalid SQLite boolean');
    case 'timestamp without time zone': {
      const date =
        typeof value === 'bigint'
          ? new Date(Number(value))
          : new Date(
              String(value)
                .replace(' ', 'T')
                .replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)$/, '$1Z'),
            );
      return date.toISOString();
    }
    case 'jsonb':
      if (typeof value !== 'string') throw new Error('Invalid SQLite JSON');
      JSON.parse(value);
      return value;
    default:
      return value;
  }
}

export async function importSqlite(file: string, destination: string) {
  const sqlite = new Database(file, { readonly: true, safeIntegers: true });
  const pg = new Client({ connectionString: destination });
  try {
    const integrity = sqlite.query<{ quick_check: string }, []>('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok')
      throw new Error('SQLite quick_check failed');
    if (sqlite.query('PRAGMA foreign_key_check').get()) throw new Error('SQLite foreign_key_check failed');
    const source = sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name <> '_prisma_migrations' ORDER BY name",
      )
      .all();
    await pg.connect();
    await pg.query('BEGIN');
    const migrations = await pg.query(
      'SELECT 1 FROM public."_prisma_migrations" WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL',
      [baseline],
    );
    if (migrations.rowCount !== 1) throw new Error('Apply the Chintu PostgreSQL baseline before importing');
    const { rows: dimensions } = await pg.query<Column>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> '_prisma_migrations' ORDER BY table_name, ordinal_position`,
    );
    const tables = Map.groupBy(dimensions, (column) => column.table_name);
    if (source.length !== tables.size || source.some(({ name }) => !tables.has(name))) {
      throw new Error('SQLite and PostgreSQL table lists differ');
    }
    await pg.query(
      `LOCK TABLE ${source.map(({ name }) => tableName(name)).join(', ')} IN ACCESS EXCLUSIVE MODE`,
    );
    for (const { name } of source) {
      const { rowCount } = await pg.query(`SELECT 1 FROM ${tableName(name)} LIMIT 1`);
      if (rowCount) throw new Error(`PostgreSQL table ${name} already contains data`);
    }
    const { rows: foreignKeys } = await pg.query<{ table: string; name: string }>(
      `SELECT c.relname AS "table", k.conname AS name
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND k.contype = 'f' AND NOT k.condeferrable`,
    );
    for (const key of foreignKeys) {
      await pg.query(`ALTER TABLE ${tableName(key.table)} ALTER CONSTRAINT ${quote(key.name)} DEFERRABLE`);
    }
    await pg.query('SET CONSTRAINTS ALL DEFERRED');
    const counts: Record<string, number> = {};
    for (const [table, columns] of tables) {
      const sourceColumns = sqlite.query<{ name: string }, []>(`PRAGMA table_info(${quote(table)})`).all();
      if (
        sourceColumns.length !== columns.length ||
        columns.some((column) => !sourceColumns.some(({ name }) => name === column.column_name))
      ) {
        throw new Error(`Column lists differ for ${table}`);
      }
      const selected = columns.map(({ column_name }) => quote(column_name)).join(', ');
      const prefix = `INSERT INTO ${tableName(table)} (${selected}) VALUES `;
      const records = sqlite.query<Record<string, unknown>, []>(`SELECT ${selected} FROM ${quote(table)}`);
      let count = 0;
      let rows: string[] = [];
      let values: unknown[] = [];
      const flush = async () => {
        if (!rows.length) return;
        try {
          await pg.query(prefix + rows.join(', '), values);
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? error.code : 'unknown';
          throw new Error(`Import failed in PostgreSQL table ${table} (SQLSTATE ${code})`, { cause: error });
        }
        rows = [];
        values = [];
      };
      for (const row of records.iterate()) {
        rows.push(
          `(${columns.map((column) => `$${values.push(convert(row[column.column_name], column))}`).join(', ')})`,
        );
        count++;
        if (rows.length === 100) await flush();
      }
      await flush();
      const {
        rows: [verified],
      } = await pg.query<{ count: string }>(`SELECT count(*) FROM ${tableName(table)}`);
      if (Number(verified?.count) !== count) throw new Error(`Count verification failed for ${table}`);
      counts[table] = count;
    }
    await pg.query('SET CONSTRAINTS ALL IMMEDIATE');
    for (const key of foreignKeys) {
      await pg.query(
        `ALTER TABLE ${tableName(key.table)} ALTER CONSTRAINT ${quote(key.name)} NOT DEFERRABLE`,
      );
    }
    await pg.query('COMMIT');
    return counts;
  } finally {
    sqlite.close();
    await pg.end();
  }
}

if (import.meta.main) {
  const file = process.argv[2];
  const destination = process.env.DIRECT_DATABASE_URL;
  if (!file || !destination) {
    console.error(
      'Usage: set DIRECT_DATABASE_URL and run bun scripts/import-sqlite.ts /path/to/stopped-source-snapshot.db',
    );
    process.exitCode = 1;
  } else {
    try {
      const counts = await importSqlite(file, destination);
      console.log(JSON.stringify({ importedRowsByTable: counts }, null, 2));
    } catch (error) {
      console.error('SQLite import aborted. The PostgreSQL transaction was not committed.');
      if (error instanceof Error && !('code' in error)) console.error(error.message);
      process.exitCode = 1;
    }
  }
}
