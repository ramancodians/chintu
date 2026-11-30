/**
 * Manual Self-Improving Agent run for ONE business (Claude Opus 5.5).
 *
 *   bun scripts/self-improve.ts <businessId> [--dry-run]
 *
 * --dry-run calls Opus and prints what it would apply / propose / drop, but writes nothing (the run row and its
 * token cost are still logged). Without --dry-run the manual cooldown and the daily budget apply.
 * Run on the VPS: `docker exec chintu-app bun scripts/self-improve.ts <businessId>`.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { createPrismaClient } from '../lib/prisma';
import { FsKnowledgeStore } from '../modules/knowledge-base';
import { knowledgeBaseRoot } from '../modules/knowledge-base/service';
import { configureSelfImprove, runSelfImprovement } from '../modules/self-improve';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { 'dry-run': { type: 'boolean', default: false } },
});
const [businessId] = positionals;
if (!businessId) {
  console.error('usage: bun scripts/self-improve.ts <businessId> [--dry-run]');
  process.exit(2);
}

const prisma = createPrismaClient(process.env.DATABASE_URL ?? '');
configureSelfImprove({ prisma, store: new FsKnowledgeStore(knowledgeBaseRoot()) });
try {
  const result = await runSelfImprovement(businessId, { trigger: 'manual', dryRun: values['dry-run'] });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await prisma.$disconnect();
}
