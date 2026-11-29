/**
 * BullMQ trigger layer for the Organiser. Postgres (ScheduledJob) is the source of truth; Redis only decides WHEN a
 * fire happens:
 *   ONCE     → queue.add('fire', { jobId }, { delay, jobId: `once-<id>` })
 *   INTERVAL → queue.upsertJobScheduler(`sched-<id>`, { every, startDate })
 *   CRON     → queue.upsertJobScheduler(`sched-<id>`, { pattern, tz })
 * Pause / delete / done remove both; update re-upserts. On boot every ACTIVE job is re-synced. If Redis is not
 * reachable the backend keeps running with a warning (jobs can still be run now; they just don't fire).
 */
import { Queue, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';

export const ORGANISER_QUEUE = 'organiser';

export interface SchedulableJob {
  id: string;
  status: string;
  scheduleKind: string;
  scheduleExpr: string;
  timezone: string;
  nextRunAt: Date | null;
}

let queue: Queue | null = null;
let worker: Worker | null = null;
const connections: IORedis[] = [];

export const schedulerReady = () => queue !== null;

const onceId = (id: string) => `once-${id}`;
const schedId = (id: string) => `sched-${id}`;

async function redisReachable(url: string): Promise<boolean> {
  const probe = new IORedis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    retryStrategy: () => null,
  });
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
    if (Date.now() - last > 60_000) console.warn('[organiser] redis error', error.message);
    last = Date.now();
  });
  connections.push(conn);
  return conn;
}

export async function startScheduler(options: {
  redisUrl: string;
  process: (jobId: string) => Promise<void>;
  activeJobs: () => Promise<SchedulableJob[]>;
}): Promise<boolean> {
  if (!(await redisReachable(options.redisUrl))) {
    console.warn(`[organiser] Redis not reachable at ${options.redisUrl}; scheduled jobs will not fire.`);
    return false;
  }
  queue = new Queue(ORGANISER_QUEUE, {
    connection: connection(options.redisUrl),
    defaultJobOptions: { removeOnComplete: 100, removeOnFail: 100, attempts: 1 },
  });
  worker = new Worker(
    ORGANISER_QUEUE,
    async (job: Job<{ jobId: string }>) => {
      await options.process(job.data.jobId);
    },
    { connection: connection(options.redisUrl), concurrency: 2 },
  );
  worker.on('failed', (job, error) => console.warn('[organiser] fire failed', job?.data?.jobId, error.message));
  const active = await options.activeJobs();
  for (const job of active) await syncJob(job).catch((e) => console.warn('[organiser] sync failed', job.id, e));
  console.log(`[organiser] scheduler ready (${active.length} active jobs synced)`);
  return true;
}

export async function unscheduleJob(id: string): Promise<void> {
  if (!queue) return;
  await queue.removeJobScheduler(schedId(id)).catch(() => false);
  await queue.remove(onceId(id)).catch(() => 0);
}

/** Make Redis match the job row. Safe to call repeatedly. */
export async function syncJob(job: SchedulableJob): Promise<void> {
  if (!queue) return;
  await unscheduleJob(job.id);
  if (job.status !== 'ACTIVE') return;
  const template = { name: 'fire', data: { jobId: job.id } };
  if (job.scheduleKind === 'ONCE') {
    if (!job.nextRunAt) return;
    await queue.add('fire', template.data, {
      jobId: onceId(job.id),
      delay: Math.max(0, job.nextRunAt.getTime() - Date.now()),
      removeOnComplete: true,
      removeOnFail: true,
    });
  } else if (job.scheduleKind === 'INTERVAL') {
    await queue.upsertJobScheduler(
      schedId(job.id),
      { every: Number(job.scheduleExpr) * 60_000, ...(job.nextRunAt ? { startDate: job.nextRunAt } : {}) },
      template,
    );
  } else {
    await queue.upsertJobScheduler(schedId(job.id), { pattern: job.scheduleExpr, tz: job.timezone }, template);
  }
}

export async function stopScheduler(): Promise<void> {
  await worker?.close().catch(() => {});
  await queue?.close().catch(() => {});
  for (const conn of connections.splice(0)) conn.disconnect();
  worker = null;
  queue = null;
}
