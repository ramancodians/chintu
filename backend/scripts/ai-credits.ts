import { parseArgs } from 'node:util';
import { createPrismaClient } from '../lib/prisma';
import { AiCreditService } from '../modules/ai-credits/service';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    business: { type: 'string' },
    operator: { type: 'string' },
    credits: { type: 'string' },
    reason: { type: 'string' },
    reference: { type: 'string' },
    job: { type: 'string' },
    units: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
  },
});

function required(value: string | undefined, flag: string) {
  if (!value?.trim()) throw new Error(`${flag} is required.`);
  return value.trim();
}

function boundary(value: string | undefined, flag: string) {
  const input = required(value, flag);
  const date = new Date(input);
  if (
    !/^\d{4}-\d\d-\d\d$/.test(input) ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== input
  )
    throw new Error(`${flag} must be a UTC date (YYYY-MM-DD).`);
  return date;
}

async function main() {
  const [command] = positionals;
  if (
    positionals.length !== 1 ||
    !['grant', 'resolve-failed', 'resolve-delivered', 'export'].includes(command!)
  )
    throw new Error(
      'Usage: ai-credits.ts <grant|resolve-failed|resolve-delivered|export> --business BUSINESS_ID [options]',
    );
  const businessId = required(values.business, '--business');
  const db = createPrismaClient(required(process.env.DATABASE_URL, 'DATABASE_URL'));
  try {
    if (!(await db.business.findUnique({ where: { id: businessId }, select: { id: true } })))
      throw new Error('Unknown business.');
    const credits = new AiCreditService(db);
    if (command === 'grant') {
      const amount = required(values.credits, '--credits');
      if (!/^\d+$/.test(amount)) throw new Error('--credits must be a positive whole credit amount.');
      return await credits.grant({
        businessId,
        actorId: required(values.operator, '--operator'),
        credits: Number(amount),
        reason: required(values.reason, '--reason'),
        requestKey: required(values.reference, '--reference'),
      });
    }
    if (command === 'resolve-failed' || command === 'resolve-delivered') {
      const resolution = {
        businessId,
        jobId: required(values.job, '--job'),
        actorId: required(values.operator, '--operator'),
        reason: required(values.reason, '--reason'),
        olderThan: new Date(Date.now() - 30 * 60_000),
      };
      if (command === 'resolve-failed') return await credits.cancelPending(resolution);
      const verified = required(values.units, '--units');
      if (!/^\d+$/.test(verified)) throw new Error('--units must be a positive whole number.');
      return await credits.reconcileDelivered({ ...resolution, deliveredUnits: Number(verified) });
    }

    const from = boundary(values.from, '--from');
    const to = boundary(values.to, '--to');
    if (from >= to) throw new Error('--to must be after --from and is exclusive.');
    const createdAt = { gte: from, lt: to };
    const limit = 5_000;
    const [jobs, movements, supplierCosts] = await db.$transaction([
      db.aiCreditJob.findMany({
        where: {
          businessId,
          OR: [{ createdAt }, { updatedAt: createdAt }, { status: 'pending', createdAt: { lt: to } }],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          feature: true,
          channel: true,
          status: true,
          maxCredits: true,
          chargedCredits: true,
          deliveredUnits: true,
          priceVersion: true,
          result: true,
          createdAt: true,
          updatedAt: true,
        },
        take: limit + 1,
      }),
      db.aiCreditMovement.findMany({
        where: { businessId, createdAt },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
      }),
      db.aiCreditCost.findMany({
        where: { businessId, createdAt },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
      }),
    ]);
    if ([jobs, movements, supplierCosts].some((rows) => rows.length > limit))
      throw new Error('Export window contains too many records. Choose a shorter date range.');
    const statements = jobs.map(({ result, ...job }) => ({
      ...job,
      evidenceIncomplete: Boolean(
        result && typeof result === 'object' && !Array.isArray(result) && result.evidenceIncomplete === true,
      ),
    }));
    return { businessId, from, to, jobs: statements, movements, supplierCosts };
  } finally {
    await db.$disconnect();
  }
}

try {
  console.log(JSON.stringify(await main()));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'AI credit operation failed.');
  process.exitCode = 1;
}
