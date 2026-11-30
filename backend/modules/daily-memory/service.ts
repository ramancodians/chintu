/**
 * Daily Memory: a system job (not a user Organiser job) that, every night at 03:00 IST, summarises each business's
 * conversations from the previous day into its knowledge-base vault under `memory/`. One failing business never
 * stops the others; each logs one line.
 */
import type { PrismaClient } from '../../generated/prisma/client';
import { DAILY_MEMORY_CONFIG as CFG } from './config';
import { activeBusinessIds, collectDay, dayWindow, yesterday, type CallSummaryReader } from './collect';
import { summariseDay } from './summarise';
import { memoryExcerpt, recallMemory, writeDay, type MemoryStore } from './vault';
import { startDailyMemoryScheduler, stopDailyMemoryScheduler } from './scheduler';

export interface DailyMemoryDeps {
  prisma: PrismaClient;
  store: MemoryStore;
  readCallSummary?: CallSummaryReader;
}

let deps: DailyMemoryDeps | null = null;

export function configureDailyMemory(next: DailyMemoryDeps) {
  deps = next;
}

function requireDeps(): DailyMemoryDeps {
  if (!deps) throw new Error('Daily memory is not configured.');
  return deps;
}

export type BusinessRunResult =
  | { businessId: string; date: string; status: 'ok'; daily: string; people: number; topics: number; fallback: boolean }
  | { businessId: string; date: string; status: 'empty' | 'error'; error?: string };

/** Build (or rebuild) one business's memory for one date. Idempotent per (business, date). */
export async function runDailyMemoryForBusiness(businessId: string, date: string): Promise<BusinessRunResult> {
  const { prisma, store, readCallSummary } = requireDeps();
  const started = Date.now();
  try {
    const activity = await collectDay(prisma, businessId, dayWindow(date), readCallSummary);
    if (!activity || !activity.threads.length) {
      console.log(`[daily-memory] ${businessId} ${date} empty`);
      return { businessId, date, status: 'empty' };
    }
    const summary = await summariseDay(activity);
    const written = await writeDay(store, businessId, activity, summary);
    console.log(
      `[daily-memory] ${businessId} ${date} ok threads=${activity.threads.length} msgs=${activity.counts.messages} calls=${activity.counts.calls} people=${written.people} topics=${written.topics} model=${summary.model}${summary.fallback ? ' (fallback)' : ''} cost=$${summary.costUsd.toFixed(4)} ${Date.now() - started}ms`,
    );
    return { businessId, date, status: 'ok', ...written, fallback: summary.fallback };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[daily-memory] ${businessId} ${date} failed: ${message}`);
    return { businessId, date, status: 'error', error: message };
  }
}

/** Every business with activity on `date` (default: yesterday, India time), with limited concurrency. */
export async function runDailyMemory(date = yesterday()): Promise<BusinessRunResult[]> {
  const { prisma } = requireDeps();
  const ids = await activeBusinessIds(prisma, dayWindow(date));
  console.log(`[daily-memory] run ${date}: ${ids.length} active businesses`);
  const results: BusinessRunResult[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(CFG.businessConcurrency, ids.length) }, async () => {
    while (next < ids.length) {
      const id = ids[next++]!;
      results.push(await runDailyMemoryForBusiness(id, date));
    }
  });
  await Promise.all(workers);
  const failed = results.filter((r) => r.status === 'error').length;
  console.log(`[daily-memory] run ${date} done: ${results.length - failed} ok/empty, ${failed} failed`);
  return results;
}

export async function getMemoryExcerpt(businessId: string | null | undefined): Promise<string | null> {
  if (!deps || !businessId) return null;
  return memoryExcerpt(deps.store, businessId).catch(() => null);
}

export async function recallBusinessMemory(businessId: string, input: { query?: string; date?: string }) {
  return recallMemory(requireDeps().store, businessId, input);
}

/** Configure + register the nightly repeatable job. Returns a stop function. */
export async function startDailyMemory(options: DailyMemoryDeps & { redisUrl?: string }) {
  configureDailyMemory(options);
  const redisUrl = options.redisUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379';
  await startDailyMemoryScheduler({
    redisUrl,
    run: async (data) => {
      if (data.businessId) await runDailyMemoryForBusiness(data.businessId, data.date ?? yesterday());
      else await runDailyMemory(data.date ?? yesterday());
    },
  });
  return () => stopDailyMemoryScheduler();
}
