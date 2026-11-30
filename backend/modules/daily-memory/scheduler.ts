/**
 * BullMQ trigger for Daily Memory (same connection pattern as organiser/data-gatherer schedulers). One repeatable
 * job scheduler `daily-memory-nightly` fires `run` at 03:00 Asia/Kolkata; upsertJobScheduler is idempotent, so every
 * boot (and every replica) re-registers the same single schedule. If Redis is unreachable the backend keeps running;
 * the manual script still works.
 */
import { Queue, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { DAILY_MEMORY_CONFIG as CFG } from './config';

export interface DailyMemoryJobData {
  date?: string;
  businessId?: string;
}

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
    if (Date.now() - last > 60_000) console.warn('[daily-memory] redis error', error.message);
    last = Date.now();
  });
  connections.push(conn);
  return conn;
}

export async function startDailyMemoryScheduler(options: {
  redisUrl: string;
  run: (data: DailyMemoryJobData) => Promise<void>;
}): Promise<boolean> {
  if (!(await redisReachable(options.redisUrl))) {
    console.warn(`[daily-memory] Redis not reachable at ${options.redisUrl}; the nightly memory job will not fire.`);
    return false;
  }
  queue = new Queue(CFG.queueName, {
    connection: connection(options.redisUrl),
    defaultJobOptions: { removeOnComplete: 50, removeOnFail: 50, attempts: 1 },
  });
  worker = new Worker(
    CFG.queueName,
    async (job: Job<DailyMemoryJobData>) => options.run(job.data ?? {}),
    // One nightly run at a time; per-business parallelism is inside the run.
    { connection: connection(options.redisUrl), concurrency: 1, lockDuration: 10 * 60_000 },
  );
  worker.on('failed', (job, error) => console.warn('[daily-memory] job failed', job?.name, error.message));
  await queue.upsertJobScheduler(
    CFG.schedulerId,
    { pattern: CFG.cron, tz: CFG.timezone },
    { name: 'run', data: {} },
  );
  console.log(`[daily-memory] scheduler ready (${CFG.cron} ${CFG.timezone})`);
  return true;
}

export async function stopDailyMemoryScheduler(): Promise<void> {
  await worker?.close().catch(() => {});
  await queue?.close().catch(() => {});
  for (const conn of connections.splice(0)) conn.disconnect();
  worker = null;
  queue = null;
}
