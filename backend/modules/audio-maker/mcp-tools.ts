/**
 * MCP tools for audio-maker: pre-created call audio (Gemini TTS) and the IVR menu.
 * Generating a clip is idempotent (content-addressed) and only adds a file; making a menu live changes what callers
 * hear, so `set_ivr_menu` is a prepared write (prepare → commit_operation, owner only).
 */
import { z } from 'zod';
import {
  creditAdmissionFields,
  throwMcpAiCreditFailure,
  unwrapAiCreditFailure,
} from '../ai-credits/integration';
import {
  McpDomainError,
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpOperationHandler,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { DEFAULT_VOICE, VOICES } from './config';
import { makeAudioWithCredits, runAudioAgentWithCredits } from './credit-run';
import {
  activateIvr,
  AudioMakerError,
  getIvr,
  listClips,
  MAX_AUDIO_JOB_CLIPS,
  validateMenu,
} from './service';

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

const voiceNames = Object.keys(VOICES) as [string, ...string[]];
const menu = z
  .object({
    greeting_clip_id: z.string().min(1).max(64).describe('Clip played when the call is answered.'),
    options: z
      .array(
        z
          .object({
            digit: z
              .string()
              .regex(/^[0-9*#]$/)
              .describe('Key: 0-9, * or #.'),
            label: z.string().max(80),
            clip_id: z.string().min(1).max(64).describe('Clip played after the key is pressed.'),
          })
          .strict(),
      )
      .max(10),
    fallback_clip_id: z.string().max(64).optional().describe('Clip for no input / invalid key.'),
    goodbye_clip_id: z.string().max(64).optional().describe('Clip played before hanging up.'),
  })
  .strict();

const schemas = {
  list_call_audio: z.object({}).strict(),
  make_call_audio: z
    .object({
      text: z.string().min(1).max(1_500).describe('Exactly what the caller hears.'),
      label: z.string().max(80).optional(),
      voice: z.enum(voiceNames).optional().describe(`Gemini TTS voice; default ${DEFAULT_VOICE}.`),
      style: z
        .string()
        .max(300)
        .optional()
        .describe('Delivery direction, e.g. "warm, friendly receptionist".'),
      ...creditAdmissionFields,
    })
    .strict(),
  run_audio_maker: z
    .object({
      brief: z
        .string()
        .min(3)
        .max(4_000)
        .describe('What callers should hear, e.g. "IVR: 1 bookings, 2 timings, 3 talk to staff; Hindi".'),
      max_clips: z.number().int().min(1).max(MAX_AUDIO_JOB_CLIPS).optional(),
      ...creditAdmissionFields,
    })
    .strict(),
  get_ivr_menu: z.object({}).strict(),
  set_ivr_menu: z
    .object({
      use_draft: z.boolean().default(false).describe('Activate the saved draft instead of `menu`.'),
      menu: menu.optional(),
    })
    .strict(),
};

const toMenuInput = (m: z.infer<typeof menu>) => ({
  greetingClipId: m.greeting_clip_id,
  options: m.options.map((o) => ({ digit: o.digit, label: o.label, clipId: o.clip_id })),
  fallbackClipId: m.fallback_clip_id ?? null,
  goodbyeClipId: m.goodbye_clip_id ?? null,
});

async function asDomain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (unwrapAiCreditFailure(error).receipt) throwMcpAiCreditFailure(error);
    if (error instanceof AudioMakerError)
      throw new McpDomainError(
        error.status === 400
          ? 'INVALID_ARGUMENT'
          : error.status === 404
            ? 'NOT_FOUND'
            : error.status === 403
              ? 'FORBIDDEN'
              : 'UNAVAILABLE',
        error.message,
      );
    throwMcpAiCreditFailure(error);
  }
}

const clipOut = (c: Awaited<ReturnType<typeof listClips>>[number]) => ({
  clip_id: c.id,
  label: c.label,
  text: c.text,
  voice: c.voice,
  duration_ms: c.durationMs,
  url: c.url,
});

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'list_call_audio',
    description:
      "List the business's pre-recorded call audio clips (id, label, text, voice, duration, playable URL).",
    scope: 'biz:communications:read',
    inputSchema: inputSchema(schemas.list_call_audio),
    annotations: { title: 'List call audio', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler(ctx: McpToolContext, args: JsonObject) {
      requireMcpScope(ctx.principal, 'biz:communications:read');
      schemas.list_call_audio.parse(args);
      return { clips: (await listClips(ctx.principal.businessId)).map(clipOut) };
    },
  },
  {
    name: 'make_call_audio',
    description:
      'Create a phone prompt through OpenRouter. Reusing a saved clip uses zero credits. Estimate ivr_audio and confirm max_credits with the owner before a paid request. Reuse the same idempotency_key and inputs to check a retry.',
    scope: 'biz:communications:write',
    requiredScopes: ['biz:ai:use'],
    inputSchema: inputSchema(schemas.make_call_audio),
    annotations: {
      title: 'Make call audio',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:communications:write');
      requireMcpScope(ctx.principal, 'biz:ai:use');
      const { idempotency_key, max_credits, ...input } = schemas.make_call_audio.parse(args);
      return asDomain(() =>
        makeAudioWithCredits(
          ctx.prisma,
          {
            businessId: ctx.principal.businessId,
            actorId: ctx.principal.subjectUserId,
            channel: 'mcp',
            admission: { idempotency_key, max_credits },
          },
          input,
          ({ clip, reused }) => ({ clip: clipOut(clip), reused }),
        ),
      );
    },
  },
  {
    name: 'run_audio_maker',
    description:
      'Generate up to max_clips new phone prompts from a brief and save an IVR draft. Estimate ivr_audio for max_clips and get approval for max_credits before a paid request. Review with get_ivr_menu, then activate with set_ivr_menu.',
    scope: 'biz:ai:use',
    requiredScopes: ['biz:communications:write'],
    inputSchema: inputSchema(schemas.run_audio_maker),
    annotations: {
      title: 'Run audio-maker',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:ai:use');
      requireMcpScope(ctx.principal, 'biz:communications:write');
      const input = schemas.run_audio_maker.parse(args);
      return asDomain(() =>
        runAudioAgentWithCredits(
          ctx.prisma,
          {
            actorId: ctx.principal.subjectUserId,
            businessId: ctx.principal.businessId,
            channel: 'mcp',
            admission: input,
          },
          { brief: input.brief, maxClips: input.max_clips },
          async (result) => {
            const ivr = await getIvr(ctx.principal.businessId);
            return {
              summary: result.content,
              status: result.status,
              tool_calls: result.toolCalls.map((c) => ({
                name: c.name,
                status: c.status,
                error: c.error ?? null,
              })),
              draft: ivr.draft,
              note: 'The IVR draft is not live. Call set_ivr_menu with use_draft=true to activate it.',
            } as JsonObject;
          },
        ),
      );
    },
  },
  {
    name: 'get_ivr_menu',
    description:
      "Return the business's live IVR menu and the saved draft (greeting, digit options, fallback, goodbye clip ids).",
    scope: 'biz:communications:read',
    inputSchema: inputSchema(schemas.get_ivr_menu),
    annotations: { title: 'Get IVR menu', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:communications:read');
      schemas.get_ivr_menu.parse(args);
      return (await getIvr(ctx.principal.businessId)) as unknown as JsonObject;
    },
  },
  {
    name: 'set_ivr_menu',
    description:
      'Prepare making an IVR menu live on calls (the saved draft, or the given menu of existing clip ids). Returns a preview and an operation to confirm with commit_operation. Owner only.',
    scope: 'biz:communications:write',
    ownerOnly: true,
    inputSchema: inputSchema(schemas.set_ivr_menu),
    annotations: {
      title: 'Set IVR menu',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(ctx, args) {
      requireMcpScope(ctx.principal, 'biz:communications:write');
      const input = schemas.set_ivr_menu.parse(args);
      return asDomain(async () => {
        const businessId = ctx.principal.businessId;
        const source = input.use_draft
          ? (await getIvr(businessId)).draft
          : input.menu
            ? toMenuInput(input.menu)
            : null;
        if (!source)
          throw new AudioMakerError(
            400,
            input.use_draft ? 'No IVR draft saved.' : 'Give `menu` or use_draft=true.',
          );
        const checked = await validateMenu(businessId, source);
        const clips = new Map((await listClips(businessId)).map((c) => [c.id, c]));
        return ctx.prepareOperation({
          action: 'IVR_MENU_ACTIVATE',
          command: { menu: checked } as unknown as JsonObject,
          preview: {
            greeting: clips.get(checked.greetingClipId)?.text ?? null,
            options: checked.options.map((o) => ({
              digit: o.digit,
              label: o.label,
              says: clips.get(o.clipId)?.text ?? null,
            })),
            fallback: checked.fallbackClipId ? (clips.get(checked.fallbackClipId)?.text ?? null) : null,
            goodbye: checked.goodbyeClipId ? (clips.get(checked.goodbyeClipId)?.text ?? null) : null,
          },
        });
      });
    },
  },
];

export const mcpOperations: McpOperationHandler[] = [
  {
    action: 'IVR_MENU_ACTIVATE',
    scopes: ['biz:communications:write'],
    ownerOnly: true,
    async execute(_tx, principal, command) {
      const menuInput = command.menu as Parameters<typeof activateIvr>[1];
      return asDomain(
        async () => ({ live: await activateIvr(principal.businessId, menuInput) }) as unknown as JsonObject,
      );
    },
  },
];
