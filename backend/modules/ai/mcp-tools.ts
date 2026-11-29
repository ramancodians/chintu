/**
 * MCP tool for the ai module: run the in-process assistant engine for the principal's business.
 * Business/user come only from the principal (the engine also rejects model-supplied ids).
 */
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { aiModelLevels } from '../../config/ai-models';
import { creditAdmissionFields, throwMcpAiCreditFailure } from '../ai-credits/integration';
import {
  requireMcpScope,
  type JsonObject,
  type McpInputSchema,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { createAiEngine, type AiEngine } from './engine';
import { runAssistantWithCredits } from './credit-run';
import { getAiModelAccess } from './model-access';

let configured: AiEngine | null = null;
const engines = new WeakMap<PrismaClient, AiEngine>();

/** Optional wiring: pass the shared engine from backend/index.ts so MCP runs use the same tools. */
export function configureAiMcp(options: { engine: AiEngine; prisma?: PrismaClient }) {
  if (options.prisma) engines.set(options.prisma, options.engine);
  else configured = options.engine;
}

function engineFor(prisma: PrismaClient): AiEngine {
  let engine = engines.get(prisma);
  if (!engine) {
    engine = configured ?? createAiEngine({ prisma });
    engines.set(prisma, engine);
  }
  return engine;
}

function inputSchema(schema: z.ZodType): McpInputSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as unknown as McpInputSchema;
}

const MAX_RESULT_CHARS = 4000;
const schema = z
  .object({
    prompt: z.string().trim().min(1).max(8000),
    history: z
      .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(8000) }).strict())
      .max(20)
      .optional(),
    max_steps: z.number().int().min(1).max(8).optional(),
    model_level: z.enum(aiModelLevels).optional().describe('Use an available level from list_ai_model_levels. Defaults to fast.'),
    ...creditAdmissionFields,
  })
  .strict();

function bounded(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}…[truncated]` : text;
}

async function runAssistant(ctx: McpToolContext, args: JsonObject) {
  const p = ctx.principal;
  requireMcpScope(p, 'biz:ai:use');
  const input = schema.parse(args);
  return runAssistantWithCredits(
    ctx.prisma,
    engineFor(ctx.prisma),
    {
      userId: p.subjectUserId,
      businessId: p.businessId,
      channel: 'mcp',
      messages: [...(input.history ?? []), { role: 'user', content: input.prompt }],
      maxSteps: input.max_steps,
      modelLevel: input.model_level,
    },
    input,
    (result) => ({
      content: result.content,
      status: result.status,
      steps: result.steps,
      usage: {
        model: result.usage.model,
        input_tokens: result.usage.inputTokens,
        output_tokens: result.usage.outputTokens,
      },
      tool_calls: result.toolCalls.map((call) => ({
        name: call.name,
        status: call.status,
        ...(call.status === 'ok' ? { result: bounded(call.result) } : { error: call.error ?? null }),
      })),
      ...(result.guardrail ? { guardrail: result.guardrail } : {}),
      note: 'AI-generated text; it may be wrong and is not professional advice. Review before acting on it.',
    }),
  ).catch(throwMcpAiCreditFailure);
}

export const mcpTools: McpToolDefinition[] = [
  {
    name: 'list_ai_model_levels',
    description: 'List the Chintu assistant model levels available under the current workspace subscription.',
    scope: 'biz:ai:use',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: {
      title: 'Available AI model levels',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler({ prisma, principal }, args) {
      z.strictObject({}).parse(args);
      return getAiModelAccess(prisma, principal.businessId);
    },
  },
  {
    name: 'run_assistant',
    description:
      "Run the business's built-in AI assistant on a prompt and return its reply and tools used. Estimate the job and get the user's spending approval before calling with max_credits and a stable idempotency_key if pilot charges apply. Retry with the same inputs and key to check the original receipt.",
    scope: 'biz:ai:use',
    inputSchema: inputSchema(schema),
    annotations: {
      title: 'Run business assistant',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: runAssistant,
  },
];
