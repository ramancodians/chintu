/**
 * BullMQ trigger layer for the Data Gatherer, on its own queue (`data-gatherer`) so it never counts toward the owner's
 * 5 Organiser jobs. Postgres (GathererAction rows with status SCHEDULED) is the source of truth; Redis only decides
 * when they fire. Each scheduled action is one delayed job `action-<id>`; a repeatable `sweep` enrols new businesses
 * and re-plans. Every fire re-checks all guardrails in SQL before doing anything (service.ts).
 */
import { Queue, Worker, type Job } from 'bullmq';
import IORedis from 'ioredis';
import { GATHERER_CONFIG } from './config';

let queue: Queue | null = null;
let worker: Worker | null = null;
const connections: IORedis[] = [];

export const gathererSchedulerReady = () => queue !== null;
const jobIdFor = (actionId: string) => `action-${actionId}`;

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
    if (Date.now() - last > 60_000) console.warn('[data-gatherer] redis error', error.message);
    last = Date.now();
  });
  connections.push(conn);
  return conn;
}

export async function startGathererScheduler(options: {
  redisUrl: string;
  fireAction: (actionId: string) => Promise<void>;
  sweep: () => Promise<void>;
  pending: () => Promise<Array<{ id: string; scheduledAt: Date | null }>>;
}): Promise<boolean> {
  if (!(await redisReachable(options.redisUrl))) {
    console.warn(`[data-gatherer] Redis not reachable at ${options.redisUrl}; outreach will not fire.`);
    return false;
  }
  queue = new Queue(GATHERER_CONFIG.queueName, {
    connection: connection(options.redisUrl),
    defaultJobOptions: { removeOnComplete: 200, removeOnFail: 200, attempts: 1 },
  });
  worker = new Worker(
    GATHERER_CONFIG.queueName,
    async (job: Job<{ actionId?: string }>) => {
      if (job.name === 'sweep') await options.sweep();
      else if (job.data.actionId) await options.fireAction(job.data.actionId);
    },
    { connection: connection(options.redisUrl), concurrency: 2 },
  );
  worker.on('failed', (job, error) =>
    console.warn('[data-gatherer] job failed', job?.name, job?.data, error.message),
  );
  await queue.upsertJobScheduler(
    'gatherer-sweep',
    { every: GATHERER_CONFIG.sweepEveryMinutes * 60_000 },
    { name: 'sweep', data: {} },
  );
  const pending = await options.pending();
  for (const action of pending) await enqueueAction(action.id, action.scheduledAt ?? new Date());
  console.log(`[data-gatherer] scheduler ready (${pending.length} scheduled actions synced)`);
  return true;
}

export async function enqueueAction(actionId: string, at: Date): Promise<void> {
  if (!queue) return;
  await queue.remove(jobIdFor(actionId)).catch(() => 0);
  await queue.add(
    'action',
    { actionId },
    {
      jobId: jobIdFor(actionId),
      delay: Math.max(0, at.getTime() - Date.now()),
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

export async function dequeueAction(actionId: string): Promise<void> {
  if (!queue) return;
  await queue.remove(jobIdFor(actionId)).catch(() => 0);
}

/** Action ids currently delayed/waiting in Redis (status + verification). */
export async function queuedActionIds(): Promise<string[]> {
  if (!queue) return [];
  const jobs = await queue.getJobs(['delayed', 'waiting']);
  return jobs.filter((j) => j?.name === 'action').map((j) => String(j.data.actionId));
}

export async function stopGathererScheduler(): Promise<void> {
  await worker?.close().catch(() => {});
  await queue?.close().catch(() => {});
  for (const conn of connections.splice(0)) conn.disconnect();
  worker = null;
  queue = null;
}
