import { randomUUID } from 'node:crypto';
import type { Content } from '@google/genai';
import type { PrismaClient } from '../../generated/prisma/client';
import { aiAgents } from '../../config/ai-models';
import { createAuditLog, type AuditEventInput } from '../audit';
import { BusinessTool, createModelFromEnv, runAgent, type ModelHandle, type ToolCallRecord } from './adk';
import { GENERIC_SYSTEM_PROMPT, loadSystemPrompt } from './system-prompt';
import { createDefaultToolRegistry, ToolRegistry } from './tools/registry';
import type { AiRunInput, AiRunResult, AiUsage, ChatMessage, ToolContext, ToolDefinition } from './types';
import { resolveAiModelLevel } from './model-access';

/** Same bound as ai.dentnode.com's D10_AGENT_MAX_MODEL_CALLS default. */
export const DEFAULT_MAX_STEPS = aiAgents.assistant.maximumSteps;
const MAX_STEPS_CEILING = 32;
const MAX_HISTORY_MESSAGES = 40;
const CALL_ONLY_TOOLS = new Set(['ask_keypad']);

export interface AiEngineOptions {
  /** Explicit model injection. Otherwise use the workspace's available OpenRouter model or the offline mock. */
  model?: ModelHandle;
  tools?: ToolRegistry | ToolDefinition<any>[];
  /** When given, every run is recorded as an AiRun row (best-effort, never fails the run). */
  prisma?: PrismaClient;
  /**
   * Fixed default system prompt. When omitted, the default is built per run from the business's
   * name and industry template ("You are the assistant for {name}, a {industry}…").
   */
  defaultSystem?: string;
  maxSteps?: number;
}

export interface AiEngine {
  readonly model: ModelHandle;
  readonly tools: ToolRegistry;
  run(input: AiRunInput): Promise<AiRunResult>;
}

/**
 * Prior turns → Gemini contents. Earlier tool calls and results are replayed as plain text: Gemini 3 rejects a
 * replayed functionCall without the thought signature it was issued with, and callers' history doesn't carry one.
 */
function toContent(message: ChatMessage): Content | null {
  switch (message.role) {
    case 'user':
      return { role: 'user', parts: [{ text: message.content }] };
    case 'assistant': {
      const calls = (message.toolCalls ?? []).map(
        (c) => `[called tool ${c.name} with ${c.arguments || '{}'}]`,
      );
      const text = [message.content ?? '', ...calls].filter(Boolean).join('\n');
      return text ? { role: 'model', parts: [{ text }] } : null;
    }
    case 'tool':
      return { role: 'user', parts: [{ text: `[tool ${message.name} result: ${message.content}]` }] };
    default:
      return null;
  }
}

export function createAiEngine(options: AiEngineOptions = {}): AiEngine {
  const model = options.model ?? createModelFromEnv();
  const tools =
    options.tools instanceof ToolRegistry
      ? options.tools
      : options.tools
        ? new ToolRegistry(options.tools)
        : createDefaultToolRegistry();
  const prisma = options.prisma;
  const audit = prisma ? createAuditLog(prisma) : undefined;

  async function record(
    input: AiRunInput,
    usage: AiUsage,
    status: 'ok' | 'error' | 'step_limit',
    error?: string,
  ): Promise<string | undefined> {
    if (!prisma) return;
    try {
      const run = await prisma.aiRun.create({
        data: {
          userId: input.userId,
          businessId: input.businessId ?? null,
          channel: input.channel ?? 'api',
          model: usage.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd ?? null,
          status,
          error: error ?? null,
        },
        select: { id: true },
      });
      return run.id;
    } catch (err) {
      // Metering is best-effort and must not affect the AI response (same rule as the reference).
      console.warn('[ai] failed to record AiRun', err instanceof Error ? err.message : err);
    }
  }

  async function defaultSystemFor(businessId: string | null | undefined): Promise<string> {
    if (!prisma) return GENERIC_SYSTEM_PROMPT;
    try {
      return await loadSystemPrompt(prisma, businessId);
    } catch {
      return GENERIC_SYSTEM_PROMPT;
    }
  }

  async function run(input: AiRunInput): Promise<AiRunResult> {
    const level = await resolveAiModelLevel(prisma, input.businessId, input.modelLevel);
    const selectedModel = options.model ?? (level === 'fast' ? model : createModelFromEnv(process.env, level));
    const maxSteps = Math.min(
      Math.max(1, input.maxSteps ?? options.maxSteps ?? DEFAULT_MAX_STEPS),
      MAX_STEPS_CEILING,
    );
    const ctx: ToolContext = {
      userId: input.userId,
      businessId: input.businessId ?? null,
      callId: input.callId ?? null,
    };
    const toolCalls: ToolCallRecord[] = [];
    const requestId = audit ? randomUUID() : undefined;
    const auditTool = (
      action: string,
      outcome: AuditEventInput['outcome'],
      errorCode?: string,
      durationMs?: number,
    ) => {
      audit?.enqueue({
        source: 'agent',
        action,
        outcome,
        actorUserId: ctx.userId,
        businessId: ctx.businessId,
        targetType: 'tool',
        requestId,
        errorCode,
        durationMs,
      });
    };
    const recordToolCall = (call: ToolCallRecord, durationMs: number) => {
      toolCalls.push(call);
      const succeeded = call.status === 'ok';
      auditTool(call.name, succeeded ? 'success' : 'failure', succeeded ? undefined : 'TOOL_FAILED', durationMs);
    };
    // Call-only tools (ask_keypad) are offered only when the run is on a live call.
    const adkTools = tools
      .list(input.tools)
      .filter((tool) => ctx.callId || !CALL_ONLY_TOOLS.has(tool.name))
      .map((tool) => new BusinessTool(tool, ctx, recordToolCall, input.onToolCallStart));

    const system = input.system ?? options.defaultSystem ?? (await defaultSystemFor(input.businessId));
    const callerSystem = input.messages.filter((m) => m.role === 'system').map((m) => m.content);
    const instruction = [system, ...callerSystem].filter(Boolean).join('\n\n');
    const history = input.messages.filter((m) => m.role !== 'system').slice(-MAX_HISTORY_MESSAGES);
    const lastUser = history.map((m) => m.role).lastIndexOf('user');
    const newMessage: Content =
      lastUser >= 0 && lastUser === history.length - 1
        ? { role: 'user', parts: [{ text: history[lastUser]!.content as string }] }
        : { role: 'user', parts: [{ text: 'Continue.' }] };
    const prior = (lastUser === history.length - 1 ? history.slice(0, -1) : history)
      .map(toContent)
      .filter((c): c is Content => c !== null);

    const usage: AiUsage = { inputTokens: 0, outputTokens: 0, model: selectedModel.model };
    try {
      const result = await runAgent({
        model: selectedModel,
        userId: input.userId,
        instruction,
        history: prior,
        newMessage,
        tools: adkTools,
        onToolRejected: (name, code) =>
          auditTool(name ?? 'unknown_tool', code === 'TOOL_NOT_FOUND' ? 'denied' : 'failure', code),
        maxLlmCalls: maxSteps,
        maxOutputTokens: input.maxTokens,
        signal: input.signal,
      });
      usage.inputTokens = result.inputTokens;
      usage.outputTokens = result.outputTokens;
      if (result.costUsd !== undefined) usage.costUsd = result.costUsd;

      if (result.limitReached) {
        const runId = await record(input, usage, 'step_limit', 'Model call limit reached');
        return {
          runId,
          content: 'I could not complete that request within the allowed steps. Please try again.',
          toolCalls,
          usage,
          steps: maxSteps,
          status: 'step_limit',
        };
      }
      const runId = await record(input, usage, 'ok');
      return { runId, content: result.text, toolCalls, usage, steps: result.llmCalls, status: 'ok' };
    } catch (err) {
      await record(input, usage, 'error', err instanceof Error ? err.message : 'Model call failed');
      throw err;
    }
  }

  return { model, tools, run };
}
