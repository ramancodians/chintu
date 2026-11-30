import { Router, type Request, type Response } from 'express';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import {
  createJob,
  DELIVER_CHANNELS,
  type DeliverChannel,
  deleteJob,
  getJob,
  listJobs,
  listRuns,
  OrganiserError,
  runJobNow,
  serializeJob,
  serializeRun,
  updateJob,
} from './service';

const deliverChannel = (v: unknown) =>
  (DELIVER_CHANNELS as readonly unknown[]).includes(v) ? (v as DeliverChannel) : undefined;

/**
 * Mounted at /api/organiser (signed-in users). The business is always the caller's own (User.businessId).
 *   GET    /jobs              list (?include_done=1)
 *   POST   /jobs              { name?, prompt, schedule, timezone?, max_runs?, deliver? }
 *   GET    /jobs/:id          job + recent runs
 *   PATCH  /jobs/:id          { name?, prompt?, schedule?, timezone?, max_runs?, deliver?, status?: ACTIVE|PAUSED }
 *   DELETE /jobs/:id
 *   POST   /jobs/:id/run      run now (AI turn), returns the run row
 */
export function createOrganiserRouter(prisma: PrismaClient, jwtSecret: string): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  const scope = async (req: Request) => {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    if (!user?.businessId) throw new OrganiserError('NOT_FOUND', 'Create your business first.');
    return { userId, businessId: user.businessId };
  };
  const handle =
    (fn: (req: Request, s: { userId: string; businessId: string }) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        res.json(await fn(req, await scope(req)));
      } catch (error) {
        if (error instanceof OrganiserError) res.status(error.status).json({ error: error.message, code: error.code });
        else {
          console.error('[organiser] request failed', error);
          res.status(500).json({ error: 'Organiser request failed.' });
        }
      }
    };
  const body = (req: Request) => (req.body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const id = (req: Request) => String(req.params.id);

  router.get(
    '/jobs',
    handle(async (req, s) => ({
      jobs: (await listJobs(prisma, s.businessId, { includeDone: req.query.include_done === '1' })).map(serializeJob),
    })),
  );
  router.post(
    '/jobs',
    handle(async (req, s) => {
      const b = body(req);
      const job = await createJob(prisma, s, {
        name: str(b.name),
        prompt: str(b.prompt) ?? '',
        schedule: str(b.schedule) ?? '',
        timezone: str(b.timezone),
        maxRuns: typeof b.max_runs === 'number' ? b.max_runs : null,
        deliver: deliverChannel(b.deliver) ?? 'internal',
      });
      return { job: serializeJob(job) };
    }),
  );
  router.get(
    '/jobs/:id',
    handle(async (req, s) => {
      const job = await getJob(prisma, s.businessId, id(req));
      return { job: serializeJob(job), runs: (await listRuns(prisma, s.businessId, job.id, 20)).map(serializeRun) };
    }),
  );
  router.patch(
    '/jobs/:id',
    handle(async (req, s) => {
      const b = body(req);
      const job = await updateJob(prisma, s.businessId, id(req), {
        name: str(b.name),
        prompt: str(b.prompt),
        schedule: str(b.schedule),
        timezone: str(b.timezone),
        maxRuns: typeof b.max_runs === 'number' || b.max_runs === null ? (b.max_runs as number | null) : undefined,
        deliver: deliverChannel(b.deliver),
        status: b.status === 'PAUSED' || b.status === 'ACTIVE' ? b.status : undefined,
      });
      return { job: serializeJob(job) };
    }),
  );
  router.delete(
    '/jobs/:id',
    handle(async (req, s) => {
      const job = await deleteJob(prisma, s.businessId, id(req));
      return { deleted: true, job_id: job.id };
    }),
  );
  router.post(
    '/jobs/:id/run',
    handle(async (req, s) => ({ run: serializeRun(await runJobNow(s.businessId, id(req))) })),
  );
  return router;
}
