/**
 * MCP tools for the Organiser (scheduled reminders and agent tasks). Reads are direct; writes are
 * prepare → commit_operation. Business and creator come only from the principal.
 * Tool surface mirrors Hermes `tools/cronjob_tools.py` (create / list / update / pause / resume / remove / run).
 */
import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpOperationHandler,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { MAX_SCHEDULED_JOBS_PER_BUSINESS } from './prompt';
import { formatInTz } from './schedule';
import {
  createJob,
  deleteJob,
  DELIVER_CHANNELS,
  getJob,
  listJobs,
  listRuns,
  OrganiserError,
  planJob,
  runJobNow,
  serializeJob,
  serializeRun,
  updateJob,
  withDefaultTimezone,
} from './service';

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OrganiserError) throw new McpDomainError(error.code, error.message);
    throw error;
  }
}

const SCHEDULE_DESC =
  'When to run: "30m" / "2h" / "1d" (once, from now), "every 2h" (recurring, min 5m), a 5-field cron like "0 9 * * 1" (every Monday 09:00), or a local timestamp "2026-12-01T17:00" (once). Read in the business timezone unless timezone is set. Convert natural language to one of these.';
const idempotency = z.string().trim().min(8).max(120).optional().describe('Reuse after a retry.');
const jobId = z.string().min(1).max(64).describe('Scheduled job id from list_scheduled_jobs.');

const schemas = {
  list: z.object({ include_done: z.boolean().optional() }).strict(),
  get: z.object({ job_id: jobId, runs: z.number().int().min(1).max(20).optional() }).strict(),
  create: z
    .object({
      name: z.string().trim().min(1).max(120).optional(),
      prompt: z
        .string()
        .trim()
        .min(1)
        .max(4000)
        .describe('Self-contained task the agent runs on each fire, e.g. "Remind the owner to order stock."'),
      schedule: z.string().trim().min(1).max(100).describe(SCHEDULE_DESC),
      timezone: z.string().trim().min(1).max(64).optional().describe('IANA timezone; defaults to the business.'),
      max_runs: z.number().int().min(1).max(10_000).optional().describe('Stop after N runs (recurring only).'),
      deliver: z.enum(DELIVER_CHANNELS).optional().describe(
        'internal = in-app message to the creator (default); call / whatsapp = also phone or WhatsApp the creator’s verified number; local = run log only.',
      ),
      idempotency_key: idempotency,
    })
    .strict(),
  update: z
    .object({
      job_id: jobId,
      name: z.string().trim().min(1).max(120).optional(),
      prompt: z.string().trim().min(1).max(4000).optional(),
      schedule: z.string().trim().min(1).max(100).optional().describe(SCHEDULE_DESC),
      timezone: z.string().trim().min(1).max(64).optional(),
      max_runs: z.number().int().min(1).max(10_000).nullable().optional(),
      deliver: z.enum(DELIVER_CHANNELS).optional(),
      action: z.enum(['pause', 'resume']).optional().describe('pause stops firing; resume restarts it.'),
      idempotency_key: idempotency,
    })
    .strict(),
  remove: z.object({ job_id: jobId, idempotency_key: idempotency }).strict(),
  run: z.object({ job_id: jobId }).strict(),
};

async function listTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:organiser:read');
  const input = schemas.list.parse(args);
  const jobs = await listJobs(ctx.prisma, ctx.principal.businessId, { includeDone: input.include_done });
  return {
    jobs: jobs.map(serializeJob),
    limit: MAX_SCHEDULED_JOBS_PER_BUSINESS,
    guidance: 'Confirm times back to the user with their timezone.',
  } as unknown as JsonObject;
}

async function getTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:organiser:read');
  const input = schemas.get.parse(args);
  return asDomain(async () => {
    const job = await getJob(ctx.prisma, ctx.principal.businessId, input.job_id);
    const runs = await listRuns(ctx.prisma, ctx.principal.businessId, job.id, input.runs ?? 5);
    return { job: serializeJob(job), runs: runs.map(serializeRun) } as unknown as JsonObject;
  });
}

async function prepareCreate(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:organiser:write');
  const { idempotency_key, ...input } = schemas.create.parse(args);
  return asDomain(async () => {
    const businessId = ctx.principal.businessId;
    const full = await withDefaultTimezone(ctx.prisma, businessId, {
      name: input.name,
      prompt: input.prompt,
      schedule: input.schedule,
      timezone: input.timezone ?? ctx.principal.timezone,
      maxRuns: input.max_runs ?? null,
      deliver: input.deliver,
    });
    const plan = await planJob(ctx.prisma, businessId, full);
    if (plan.existing >= MAX_SCHEDULED_JOBS_PER_BUSINESS)
      throw new OrganiserError(
        'LIMIT_REACHED',
        `This business already has ${MAX_SCHEDULED_JOBS_PER_BUSINESS} scheduled jobs (the maximum). Delete or replace one first.`,
      );
    // ONCE schedules are stored as the resolved instant so "30m" means 30m from prepare time.
    const schedule = plan.scheduleKind === 'ONCE' ? plan.scheduleExpr : full.schedule;
    return ctx.prepareOperation({
      action: 'SCHEDULED_JOB_CREATE',
      idempotencyKey: idempotency_key,
      command: { input: { ...full, schedule, maxRuns: full.maxRuns ?? null } },
      preview: {
        action: 'create_scheduled_job',
        name: plan.name,
        task: plan.prompt,
        schedule: plan.scheduleDisplay,
        timezone: plan.timezone,
        next_run_local: formatInTz(plan.nextRunAt, plan.timezone),
        next_run_at: plan.nextRunAt.toISOString(),
        deliver: plan.deliver,
        jobs_after_create: `${plan.existing + 1} of ${MAX_SCHEDULED_JOBS_PER_BUSINESS}`,
      },
    });
  });
}

async function prepareUpdate(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:organiser:write');
  const { idempotency_key, job_id, action, ...rest } = schemas.update.parse(args);
  return asDomain(async () => {
    const job = await getJob(ctx.prisma, ctx.principal.businessId, job_id);
    const patch = {
      name: rest.name,
      prompt: rest.prompt,
      schedule: rest.schedule,
      timezone: rest.timezone,
      maxRuns: rest.max_runs,
      deliver: rest.deliver,
      status: action === 'pause' ? 'PAUSED' : action === 'resume' ? 'ACTIVE' : undefined,
    };
    const changes = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (!Object.keys(changes).length) throw new OrganiserError('INVALID_ARGUMENT', 'Nothing to change.');
    return ctx.prepareOperation({
      action: 'SCHEDULED_JOB_UPDATE',
      idempotencyKey: idempotency_key,
      command: { job_id: job.id, patch: changes },
      preview: {
        action: action ? `${action}_scheduled_job` : 'update_scheduled_job',
        job_id: job.id,
        name: job.name,
        current: { schedule: job.scheduleDisplay, timezone: job.timezone, status: job.status },
        changes,
      },
    });
  });
}

async function prepareDelete(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:organiser:write');
  const input = schemas.remove.parse(args);
  return asDomain(async () => {
    const job = await getJob(ctx.prisma, ctx.principal.businessId, input.job_id);
    return ctx.prepareOperation({
      action: 'SCHEDULED_JOB_DELETE',
      idempotencyKey: input.idempotency_key,
      command: { job_id: job.id },
      preview: {
        action: 'delete_scheduled_job',
        job_id: job.id,
        name: job.name,
        schedule: job.scheduleDisplay,
        effect: 'The job stops running and its run log is deleted.',
      },
    });
  });
}

async function runNowTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:organiser:write');
  requireMcpScope(ctx.principal, 'biz:ai:use');
  const input = schemas.run.parse(args);
  return asDomain(async () => {
    const run = await runJobNow(ctx.principal.businessId, input.job_id);
    return { run: serializeRun(run) } as unknown as JsonObject;
  });
}

const write = { readOnlyHint: false, openWorldHint: false } as const;

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'list_scheduled_jobs',
    description: `List the business's Organiser jobs (reminders / scheduled agent tasks; max ${MAX_SCHEDULED_JOBS_PER_BUSINESS} active+paused) with schedule, timezone, next run and last result.`,
    scope: 'biz:organiser:read',
    inputSchema: inputSchema(schemas.list),
    annotations: { title: 'List scheduled jobs', readOnlyHint: true, openWorldHint: false },
    handler: listTool,
  },
  {
    name: 'get_scheduled_job',
    description: 'Get one Organiser job and its recent run log (output and errors).',
    scope: 'biz:organiser:read',
    inputSchema: inputSchema(schemas.get),
    annotations: { title: 'Get scheduled job', readOnlyHint: true, openWorldHint: false },
    handler: getTool,
  },
  {
    name: 'prepare_scheduled_job',
    description: `Prepare a new reminder or scheduled agent task ("remind me every Monday 9am to order stock"). Returns a preview with the next run in the business timezone; show it to the user, then call commit_operation. Max ${MAX_SCHEDULED_JOBS_PER_BUSINESS} jobs per business.`,
    scope: 'biz:organiser:write',
    inputSchema: inputSchema(schemas.create),
    annotations: { title: 'Prepare scheduled job', ...write, destructiveHint: false, idempotentHint: true },
    handler: prepareCreate,
  },
  {
    name: 'prepare_scheduled_job_update',
    description: 'Prepare an edit to a scheduled job (name, task, schedule, timezone) or pause/resume it. Confirm the preview, then commit_operation.',
    scope: 'biz:organiser:write',
    inputSchema: inputSchema(schemas.update),
    annotations: { title: 'Prepare scheduled job update', ...write, destructiveHint: false, idempotentHint: true },
    handler: prepareUpdate,
  },
  {
    name: 'prepare_scheduled_job_deletion',
    description: 'Prepare deleting a scheduled job and its run log. Confirm with the user, then commit_operation.',
    scope: 'biz:organiser:write',
    inputSchema: inputSchema(schemas.remove),
    annotations: { title: 'Prepare scheduled job deletion', ...write, destructiveHint: true, idempotentHint: true },
    handler: prepareDelete,
  },
  {
    name: 'run_scheduled_job_now',
    description: 'Run a scheduled job once right now (an AI agent turn on its stored task) and return the run log entry. Does not change its schedule. Uses AI credits.',
    scope: 'biz:organiser:write',
    requiredScopes: ['biz:ai:use'],
    inputSchema: inputSchema(schemas.run),
    annotations: { title: 'Run scheduled job now', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: runNowTool,
  },
];

const commandInput = z
  .object({
    name: z.string().optional(),
    prompt: z.string(),
    schedule: z.string(),
    timezone: z.string(),
    maxRuns: z.number().int().nullable().optional(),
    deliver: z.enum(DELIVER_CHANNELS).optional(),
  })
  .strip();

export const mcpOperations: McpOperationHandler[] = [
  {
    action: 'SCHEDULED_JOB_CREATE',
    scopes: ['biz:organiser:write'],
    async execute(tx, principal, command) {
      const input = commandInput.parse((command as { input: unknown }).input);
      const job = await asDomain(() =>
        createJob(tx, { businessId: principal.businessId, userId: principal.subjectUserId }, input),
      );
      return { job: serializeJob(job) } as unknown as JsonObject;
    },
  },
  {
    action: 'SCHEDULED_JOB_UPDATE',
    scopes: ['biz:organiser:write'],
    async execute(tx, principal, command) {
      const { job_id, patch } = command as { job_id: string; patch: Record<string, unknown> };
      const job = await asDomain(() => updateJob(tx, principal.businessId, job_id, patch));
      return { job: serializeJob(job) } as unknown as JsonObject;
    },
  },
  {
    action: 'SCHEDULED_JOB_DELETE',
    scopes: ['biz:organiser:write'],
    async execute(tx, principal, command) {
      const { job_id } = command as { job_id: string };
      const job = await asDomain(() => deleteJob(tx, principal.businessId, job_id));
      return { deleted: true, job_id: job.id, name: job.name };
    },
  },
];
