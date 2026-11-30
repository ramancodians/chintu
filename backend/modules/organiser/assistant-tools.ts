/**
 * Organiser tools for the in-app Assistant (DeepSeek via OpenRouter, modules/ai). Registered into the ai tool registry from
 * backend/index.ts (registerDefaultTools). Business/user come only from the trusted ToolContext.
 * Scheduled runs never get these tools (ORGANISER_TOOL_NAMES), so a fire cannot schedule more jobs.
 */
import type { ToolContext, ToolDefinition } from '../ai/types';
import {
  createJob,
  deleteJob,
  getOrganiserPrisma,
  getJob,
  listJobs,
  listRuns,
  ORGANISER_TOOL_NAMES,
  serializeJob,
  serializeRun,
  updateJob,
} from './service';

function scope(ctx: ToolContext) {
  const prisma = getOrganiserPrisma();
  if (!prisma) throw new Error('The Organiser is not running.');
  if (!ctx.businessId) throw new Error('Set up a business before creating reminders.');
  return { prisma, businessId: ctx.businessId, userId: ctx.userId };
}

const SCHEDULE_HELP =
  'Schedule: "30m"/"2h"/"1d" (once from now), "every 2h" (recurring), 5-field cron "0 9 * * 1" (every Monday 9:00), or local timestamp "2026-12-01T17:00" (once). Times are in the business timezone unless timezone is given.';

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
const deliver = (v: unknown) => (v === 'internal' || v === 'call' || v === 'whatsapp' ? v : undefined);

export const organiserAssistantTools: ToolDefinition<any>[] = [
  {
    name: 'organiser_list_jobs',
    description: 'List the business\'s scheduled reminders/jobs (max 5 active+paused) with next run time and timezone.',
    parameters: {
      type: 'object',
      properties: { include_done: { type: 'boolean', description: 'Also include finished jobs.' } },
      additionalProperties: false,
    },
    async handler(ctx, args: { include_done?: boolean }) {
      const s = scope(ctx);
      const jobs = await listJobs(s.prisma, s.businessId, { includeDone: args.include_done === true });
      return { jobs: jobs.map(serializeJob), limit: 5 };
    },
  },
  {
    name: 'organiser_create_job',
    description: `Create a scheduled reminder or task that an agent runs later and delivers to the user. ${SCHEDULE_HELP} Confirm the result's next_run_local and timezone back to the user.`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short name, e.g. "Order stock".' },
        prompt: { type: 'string', description: 'Self-contained task for the future run, e.g. "Remind the owner to order stock."' },
        schedule: { type: 'string', description: SCHEDULE_HELP },
        timezone: { type: 'string', description: 'IANA timezone; omit to use the business timezone.' },
        max_runs: { type: 'number', description: 'Optional: stop after this many runs (recurring only).' },
        deliver: {
          type: 'string',
          enum: ['internal', 'call', 'whatsapp'],
          description:
            'How the result reaches the user: internal = in-app message (default); call = Chintu also phones the user; whatsapp = Chintu also WhatsApps the user. Use call/whatsapp when the user says "call me" / "WhatsApp me" / "remind me on my phone".',
        },
      },
      required: ['prompt', 'schedule'],
      additionalProperties: false,
    },
    async handler(ctx, args: Record<string, unknown>) {
      const s = scope(ctx);
      const job = await createJob(s.prisma, s, {
        name: str(args.name),
        prompt: str(args.prompt) ?? '',
        schedule: str(args.schedule) ?? '',
        timezone: str(args.timezone),
        maxRuns: num(args.max_runs) ?? null,
        deliver: deliver(args.deliver),
      });
      return { job: serializeJob(job) };
    },
  },
  {
    name: 'organiser_update_job',
    description: `Edit, pause or resume a scheduled job by id. ${SCHEDULE_HELP}`,
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        schedule: { type: 'string' },
        timezone: { type: 'string' },
        status: { type: 'string', enum: ['active', 'paused'], description: 'paused = pause, active = resume.' },
        deliver: {
          type: 'string',
          enum: ['internal', 'call', 'whatsapp'],
          description:
            'How the result reaches the user: internal = in-app message (default); call = Chintu also phones the user; whatsapp = Chintu also WhatsApps the user. Use call/whatsapp when the user says "call me" / "WhatsApp me" / "remind me on my phone".',
        },
      },
      required: ['job_id'],
      additionalProperties: false,
    },
    async handler(ctx, args: Record<string, unknown>) {
      const s = scope(ctx);
      const status = str(args.status);
      const job = await updateJob(s.prisma, s.businessId, str(args.job_id) ?? '', {
        name: str(args.name),
        prompt: str(args.prompt),
        schedule: str(args.schedule),
        timezone: str(args.timezone),
        deliver: deliver(args.deliver),
        status: status === 'paused' ? 'PAUSED' : status === 'active' ? 'ACTIVE' : undefined,
      });
      return { job: serializeJob(job) };
    },
  },
  {
    name: 'organiser_delete_job',
    description: 'Delete a scheduled job by id (only when the user asks).',
    parameters: {
      type: 'object',
      properties: { job_id: { type: 'string' } },
      required: ['job_id'],
      additionalProperties: false,
    },
    async handler(ctx, args: { job_id?: string }) {
      const s = scope(ctx);
      const job = await deleteJob(s.prisma, s.businessId, args.job_id ?? '');
      return { deleted: true, job_id: job.id, name: job.name };
    },
  },
  {
    name: 'organiser_get_job',
    description: 'Get one scheduled job and its recent run log.',
    parameters: {
      type: 'object',
      properties: { job_id: { type: 'string' } },
      required: ['job_id'],
      additionalProperties: false,
    },
    async handler(ctx, args: { job_id?: string }) {
      const s = scope(ctx);
      const job = await getJob(s.prisma, s.businessId, args.job_id ?? '');
      return { job: serializeJob(job), runs: (await listRuns(s.prisma, s.businessId, job.id, 5)).map(serializeRun) };
    },
  },
];

for (const tool of organiserAssistantTools) ORGANISER_TOOL_NAMES.add(tool.name);
