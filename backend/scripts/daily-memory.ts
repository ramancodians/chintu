/**
 * Manual Daily Memory run (testing / backfill). Same code path as the 03:00 IST nightly job.
 *   bun run backend/scripts/daily-memory.ts --business <id> --date <yyyy-mm-dd>
 *   bun run backend/scripts/daily-memory.ts --date <yyyy-mm-dd>         # every business active that day
 *   bun run backend/scripts/daily-memory.ts                             # yesterday (India time), all businesses
 * Writes to KNOWLEDGE_BASE_ROOT (default backend/data/knowledge). Uses OPENROUTER_API_KEY when set, otherwise the
 * offline fallback summary. No Calling Service summaries (that bridge is wired only in the server).
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { createPrismaClient } from '../lib/prisma';
import { FsKnowledgeStore, knowledgeBaseRoot } from '../modules/knowledge-base';
import { configureDailyMemory, runDailyMemory, runDailyMemoryForBusiness, yesterday } from '../modules/daily-memory';

const { values } = parseArgs({ options: { business: { type: 'string' }, date: { type: 'string' } } });
const date = values.date?.trim() || yesterday();
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be YYYY-MM-DD');
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required.');

const prisma = createPrismaClient(databaseUrl);
try {
  configureDailyMemory({ prisma, store: new FsKnowledgeStore(knowledgeBaseRoot()) });
  const results = values.business?.trim()
    ? [await runDailyMemoryForBusiness(values.business.trim(), date)]
    : await runDailyMemory(date);
  console.log(JSON.stringify(results, null, 2));
} finally {
  await prisma.$disconnect();
}
