/**
 * MCP tools for the Data Gatherer. Other agents (and the owner) can read its status and every logged decision,
 * ask it to justify itself, and pause/resume/opt it out (prepare → commit_operation). Business comes only from the
 * principal. A supervisor's pause always wins; turning it back on after an opt-out is owner-only.
 */
import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpDb,
  type McpInputSchema,
  type McpOperationHandler,
  type McpPrincipal,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import {
  challenge,
  getAction,
  getStatus,
  GathererError,
  listActions,
  optOut,
  pause,
  planNext,
  resume,
  serializeAction,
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
    if (error instanceof GathererError) throw new McpDomainError(error.code, error.message);
    throw error;
  }
}

const actorOf = (p: McpPrincipal) =>
  p.clientId === 'webmcp' ? `owner-app:${p.subjectUserId}` : `mcp:${p.clientId}:${p.subjectUserId}`;
const isOwner = async (db: McpDb, p: McpPrincipal) =>
  Boolean(
    await db.business.findFirst({
      where: { id: p.businessId, userId: p.subjectUserId },
      select: { id: true },
    }),
  );

const idempotency = z.string().trim().min(8).max(120).optional();
const ACTION_TYPES = [
  'CALL',
  'WHATSAPP',
  'CALL_TURN',
  'CHALLENGE',
  'PAUSE',
  'RESUME',
  'OPT_OUT',
  'PERSONA',
  'SKIP',
] as const;
const schemas = {
  status: z.object({ include_persona: z.boolean().optional() }).strict(),
  list: z
    .object({ limit: z.number().int().min(1).max(100).optional(), type: z.enum(ACTION_TYPES).optional() })
    .strict(),
  explain: z.object({ action_id: z.string().min(1).max(64) }).strict(),
  challenge: z
    .object({
      question: z
        .string()
        .trim()
        .min(3)
        .max(1000)
        .describe('What the Gatherer must justify, e.g. "Why are you calling the owner again today?"'),
      action_id: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('A specific action id from list_gatherer_actions.'),
      asked_by: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .optional()
        .describe('Who is asking, e.g. "Organiser agent".'),
    })
    .strict(),
  pause: z.object({ reason: z.string().trim().min(3).max(500), idempotency_key: idempotency }).strict(),
  resume: z.object({ idempotency_key: idempotency }).strict(),
  optOut: z.object({ reason: z.string().trim().max(500).optional(), idempotency_key: idempotency }).strict(),
};

async function statusTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:read');
  const input = schemas.status.parse(args);
  const status = await getStatus(ctx.prisma, ctx.principal.businessId);
  return {
    ...status,
    persona: input.include_persona === false ? undefined : status.persona,
  } as unknown as JsonObject;
}

async function listTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:read');
  const input = schemas.list.parse(args);
  return { actions: await listActions(ctx.prisma, ctx.principal.businessId, input) } as unknown as JsonObject;
}

async function explainTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:read');
  const input = schemas.explain.parse(args);
  return asDomain(async () => {
    const action = await getAction(ctx.prisma, ctx.principal.businessId, input.action_id);
    return { action: serializeAction(action, true), justification: action.reason } as unknown as JsonObject;
  });
}

async function challengeTool(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:read');
  const input = schemas.challenge.parse(args);
  return asDomain(
    async () =>
      (await challenge(ctx.prisma, ctx.principal.businessId, {
        question: input.question,
        actionId: input.action_id,
        askedBy: `${input.asked_by ?? 'agent'} (${actorOf(ctx.principal)})`,
      })) as unknown as JsonObject,
  );
}

async function preparePause(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:write');
  const input = schemas.pause.parse(args);
  const status = await getStatus(ctx.prisma, ctx.principal.businessId);
  return ctx.prepareOperation({
    action: 'GATHERER_PAUSE',
    idempotencyKey: input.idempotency_key,
    command: { reason: input.reason },
    preview: {
      action: 'pause_data_gatherer',
      current_status: status.status,
      effect:
        'All scheduled Data Gatherer calls and WhatsApp follow-ups are cancelled until someone resumes it. A pause always wins.',
      reason: input.reason,
    },
  });
}

async function prepareResume(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:write');
  const input = schemas.resume.parse(args);
  const status = await getStatus(ctx.prisma, ctx.principal.businessId);
  if (status.opted_out && !(await isOwner(ctx.prisma, ctx.principal)))
    throw new McpDomainError(
      'FORBIDDEN',
      'The owner opted out. Only the owner can turn the Data Gatherer back on.',
    );
  return ctx.prepareOperation({
    action: 'GATHERER_RESUME',
    idempotencyKey: input.idempotency_key,
    command: {},
    preview: {
      action: 'resume_data_gatherer',
      current_status: status.status,
      effect: `The Data Gatherer starts follow-up calls (max ${status.limits.max_calls_per_day}/day, ${status.limits.window}) and WhatsApp messages to the owner again until onboarding is complete.`,
      checklist_percent: status.checklist.percent,
    },
  });
}

async function prepareOptOut(ctx: McpToolContext, args: JsonObject) {
  requireMcpScope(ctx.principal, 'biz:gatherer:write');
  const input = schemas.optOut.parse(args);
  return ctx.prepareOperation({
    action: 'GATHERER_OPT_OUT',
    idempotencyKey: input.idempotency_key,
    command: { reason: input.reason ?? null },
    preview: {
      action: 'opt_out_of_data_gatherer',
      effect:
        'Permanently stops all Data Gatherer calls and messages for this business until the owner turns it back on.',
    },
  });
}

const write = { readOnlyHint: false, openWorldHint: false } as const;

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'get_gatherer_status',
    description:
      'Data Gatherer (onboarding agent) status: the 15-item onboarding checklist (missing/partial/done, source, why it is needed), the generated business persona (persona.md), the next scheduled contact with its reason, and opt-out/pause state.',
    scope: 'biz:gatherer:read',
    inputSchema: inputSchema(schemas.status),
    annotations: { title: 'Get Data Gatherer status', readOnlyHint: true, openWorldHint: false },
    handler: statusTool,
  },
  {
    name: 'list_gatherer_actions',
    description:
      "List the Data Gatherer's logged decisions (calls, WhatsApp follow-ups, saved answers, pauses, challenges), newest first, each with its justification, target items, outcome and cost.",
    scope: 'biz:gatherer:read',
    inputSchema: inputSchema(schemas.list),
    annotations: { title: 'List Data Gatherer actions', readOnlyHint: true, openWorldHint: false },
    handler: listTool,
  },
  {
    name: 'explain_gatherer_action',
    description:
      'Full justification and details (call transcript, dial result, message body) for one Data Gatherer action id.',
    scope: 'biz:gatherer:read',
    inputSchema: inputSchema(schemas.explain),
    annotations: { title: 'Explain Data Gatherer action', readOnlyHint: true, openWorldHint: false },
    handler: explainTool,
  },
  {
    name: 'challenge_gatherer',
    description:
      'Ask the Data Gatherer "why are you doing X". It answers with its reasoning from the logged facts and guardrails, and the exchange is logged. To actually stop it, use prepare_gatherer_pause (a supervisor\'s pause always wins).',
    scope: 'biz:gatherer:read',
    inputSchema: inputSchema(schemas.challenge),
    annotations: {
      title: 'Challenge the Data Gatherer',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    handler: challengeTool,
  },
  {
    name: 'prepare_gatherer_pause',
    description:
      'Prepare pausing the Data Gatherer for this business (cancels every scheduled call and message). Show the preview, then commit_operation.',
    scope: 'biz:gatherer:write',
    inputSchema: inputSchema(schemas.pause),
    annotations: {
      title: 'Prepare Data Gatherer pause',
      ...write,
      destructiveHint: false,
      idempotentHint: true,
    },
    handler: preparePause,
  },
  {
    name: 'prepare_gatherer_resume',
    description:
      'Prepare resuming the Data Gatherer. After an owner opt-out only the owner can resume. Show the preview, then commit_operation.',
    scope: 'biz:gatherer:write',
    inputSchema: inputSchema(schemas.resume),
    annotations: {
      title: 'Prepare Data Gatherer resume',
      ...write,
      destructiveHint: false,
      idempotentHint: true,
    },
    handler: prepareResume,
  },
  {
    name: 'prepare_gatherer_opt_out',
    description:
      'Prepare permanently opting this business out of Data Gatherer calls and messages (until the owner turns it back on). Show the preview, then commit_operation.',
    scope: 'biz:gatherer:write',
    inputSchema: inputSchema(schemas.optOut),
    annotations: {
      title: 'Prepare Data Gatherer opt-out',
      ...write,
      destructiveHint: true,
      idempotentHint: true,
    },
    handler: prepareOptOut,
  },
];

/** Plan the next contact after the commit transaction has landed (planning reads committed state). */
const planAfterCommit = (businessId: string) =>
  setTimeout(
    () => void planNext(businessId).catch((e) => console.warn('[data-gatherer] plan after resume failed', e)),
    1_000,
  );

export const mcpOperations: McpOperationHandler[] = [
  {
    action: 'GATHERER_PAUSE',
    scopes: ['biz:gatherer:write'],
    async execute(tx, principal, command) {
      const reason = String((command as { reason?: unknown }).reason ?? '');
      const logged = await pause(tx, principal.businessId, actorOf(principal), reason);
      return { paused: true, action: serializeAction(logged) } as unknown as JsonObject;
    },
  },
  {
    action: 'GATHERER_RESUME',
    scopes: ['biz:gatherer:write'],
    async execute(tx, principal) {
      const owner = await isOwner(tx, principal);
      const logged = await asDomain(() => resume(tx, principal.businessId, actorOf(principal), owner));
      planAfterCommit(principal.businessId);
      return { resumed: true, action: serializeAction(logged) } as unknown as JsonObject;
    },
  },
  {
    action: 'GATHERER_OPT_OUT',
    scopes: ['biz:gatherer:write'],
    async execute(tx, principal) {
      const logged = await optOut(tx, principal.businessId, 'mcp', actorOf(principal));
      return { opted_out: true, action: serializeAction(logged) } as unknown as JsonObject;
    },
  },
];
