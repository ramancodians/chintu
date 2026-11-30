/**
 * BullMQ trigger for the Self-Improving Agent (own queue, same REDIS_URL pattern as the Organiser):
 *   - repeatable `sweep` at 04:00 Asia/Kolkata (after daily-memory at 03:00) -> one `run` job per active business
 *     (jobId `run-<businessId>-<IST date>`, so a business runs at most once per night);
 *   - worker concurrency SELF_IMPROVE_CONFIG.concurrency; the daily USD budget is re-checked before each run.
 * Redis down = warning only; the manual script / endpoint still work.
 */
import { Queue, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { SELF_IMPROVE_CONFIG as C } from './config';

let queue: Queue | null = null;
let worker: Worker | null = null;
const connections: IORedis[] = [];

async function redisReachable(url: string): Promise<boolean> {
  const probe = new IORedis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2_000, retryStrategy: () => null });
  probe.on('error', () => {});
  try {
    await probe.connect();
    return (await probe.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

function connection(url: string) {
  const conn = new IORedis(url, { maxRetriesPerRequest: null });
  let last = 0;
  conn.on('error', (error) => {
    if (Date.now() - last > 60_000) console.warn('[self-improve] redis error', error.message);
    last = Date.now();
  });
  connections.push(conn);
  return conn;
}

export async function startSelfImproveScheduler(options: {
  redisUrl: string;
  activeBusinessIds: () => Promise<string[]>;
  run: (businessId: string) => Promise<void>;
  budgetLeft: () => Promise<boolean>;
}): Promise<boolean> {
  if (!(await redisReachable(options.redisUrl))) {
    console.warn(`[self-improve] Redis not reachable at ${options.redisUrl}; nightly runs will not fire.`);
    return false;
  }
  queue = new Queue(C.queue, {
    connection: connection(options.redisUrl),
    defaultJobOptions: { removeOnComplete: 200, removeOnFail: 200, attempts: 1 },
  });
  worker = new Worker(
    C.queue,
    async (job: Job<{ businessId?: string }>) => {
      if (job.name === 'sweep') {
        if (!(await options.budgetLeft())) return console.warn('[self-improve] daily budget used up; sweep skipped');
        const ids = await options.activeBusinessIds();
        const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
        for (const businessId of ids)
          await queue!.add('run', { businessId }, { jobId: `run-${businessId}-${day}` });
        console.log(`[self-improve] sweep queued ${ids.length} businesses`);
        return;
      }
      // Tenancy: the businessId comes only from the job the sweep created.
      if (job.name === 'run' && job.data.businessId) {
        if (!(await options.budgetLeft())) return;
        await options.run(job.data.businessId);
      }
    },
    { connection: connection(options.redisUrl), concurrency: C.concurrency },
  );
  worker.on('failed', (job, error) => console.warn('[self-improve] job failed', job?.name, job?.data?.businessId, error.message));
  await queue.upsertJobScheduler('self-improve-nightly', { pattern: C.cron, tz: C.timezone }, { name: 'sweep', data: {} });
  console.log(`[self-improve] scheduler ready (${C.cron} ${C.timezone})`);
  return true;
}

export async function stopSelfImproveScheduler(): Promise<void> {
  await worker?.close().catch(() => {});
  await queue?.close().catch(() => {});
  for (const conn of connections.splice(0)) conn.disconnect();
  worker = null;
  queue = null;
}
