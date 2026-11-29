/**
 * Agent runtime, tool adapter and sanitized provider errors. OpenRouter runs use
 * a bounded tool loop. The ADK runner remains available for offline test models.
 */
import {
  BaseLlm,
  BaseTool,
  createEvent,
  InMemoryRunner,
  isFinalResponse,
  isLlmCallsLimitExceededError,
  LlmAgent,
  LogLevel,
  setLogLevel,
  StreamingMode,
  type BaseLlmConnection,
  type Event,
  type LlmRequest,
  type LlmResponse,
  type RunAsyncToolRequest,
} from '@google/adk';
import {
  ApiError,
  FinishReason,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type GroundingMetadata,
} from '@google/genai';
import { randomUUID } from 'node:crypto';
import { aiAgents, openRouterModels, textProviderRouting, type AiModelLevel } from '../../config/ai-models';
import { getAiCreditMeter, recordAiSupplierCost } from '../ai-credits/metering';
import { computeCostUsd, MODEL_TIMEOUT_MS, THINKING_LEVEL } from './config';
import { createOpenRouterClient, openRouterApiKey } from './openrouter-client';
import type { ToolContext, ToolDefinition } from './types';

setLogLevel(LogLevel.WARN);

const APP_NAME = 'chintu';
const AGENT_NAME = 'assistant';

/** Sanitized failure: message never includes provider bodies or prompts. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof ApiError)
    return new ProviderError('Model request failed', 'provider_http_error', err.status);
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
    return new ProviderError('Model request timed out', 'timeout');
  return new ProviderError('Model request failed', 'transport_error');
}

// ── models ──────────────────────────────────────────────────────────────────

export type ModelHandle =
  | { readonly name: 'vertex-gemini' | 'gemini' | 'mock'; readonly model: string; readonly llm: BaseLlm }
  | { readonly name: 'openrouter'; readonly model: string; readonly client: ReturnType<typeof createOpenRouterClient> };

export function createModelFromEnv(
  env: Record<string, string | undefined> = process.env,
  level: AiModelLevel = aiAgents.assistant.level,
): ModelHandle {
  const apiKey = openRouterApiKey(env);
  return apiKey
    ? { name: 'openrouter', model: openRouterModels.text[level], client: createOpenRouterClient({ apiKey }) }
    : createMockModel();
}

const approxTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Offline, deterministic ADK model used when OPENROUTER_API_KEY is unset.
 * - If the last user message is `/tool <name> [json-args]` and that tool is offered, it emits one tool call,
 *   then summarises the tool result on the next step.
 * - Otherwise it echoes the last user message.
 */
class MockLlm extends BaseLlm {
  constructor() {
    super({ model: 'mock-echo' });
  }

  async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    const contents = request.contents ?? [];
    const textOf = (c: Content | undefined) =>
      (c?.parts ?? [])
        .map((p) => p.text ?? '')
        .join('')
        .trim();
    const promptTokenCount = contents.reduce((sum, c) => sum + approxTokens(textOf(c)), 0);
    const reply = (text: string): LlmResponse => ({
      content: { role: 'model', parts: [{ text }] },
      usageMetadata: { promptTokenCount, candidatesTokenCount: approxTokens(text) },
      finishReason: FinishReason.STOP,
      turnComplete: true,
    });

    const last = contents[contents.length - 1];
    const response = last?.parts?.find((p) => p.functionResponse)?.functionResponse;
    if (response) {
      yield reply(`Tool ${response.name} returned: ${JSON.stringify(response.response ?? null)}`);
      return;
    }
    const lastUser = [...contents].reverse().find((c) => c.role === 'user' && textOf(c));
    const text = textOf(lastUser);
    const match = /^\/tool\s+(\S+)\s*(.*)$/s.exec(text);
    if (match && request.toolsDict?.[match[1]!]) {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(match[2]?.trim() || '{}');
      } catch {
        args = {};
      }
      yield {
        content: { role: 'model', parts: [{ functionCall: { id: 'mock_call_1', name: match[1]!, args } }] },
        usageMetadata: { promptTokenCount, candidatesTokenCount: 8 },
        finishReason: FinishReason.STOP,
      };
      return;
    }
    yield reply(`Echo: ${text}`);
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('The mock model does not support live connections');
  }
}

export function createMockModel(): { name: 'mock'; model: string; llm: BaseLlm } {
  return { name: 'mock', model: 'mock-echo', llm: new MockLlm() };
}

// ── tools ───────────────────────────────────────────────────────────────────

/** Trusted identifiers the model must never supply (mirrors the ai.dentnode.com runner). */
const RESERVED_ARGUMENTS = new Set([
  'business_id',
  'businessId',
  'call_id',
  'callId',
  'clinic_id',
  'clinicId',
  'user_id',
  'userId',
]);

/**
 * JSON Schema keywords Gemini accepts in `parametersJsonSchema`. Anything else (`$schema`, `default`, `pattern`, …)
 * is dropped; handlers still validate their own input.
 */
const SCHEMA_KEYS = new Set([
  'type',
  'format',
  'title',
  'description',
  'enum',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'anyOf',
  'properties',
  'additionalProperties',
  'required',
  'propertyOrdering',
  '$ref',
  '$defs',
]);

export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'const') out.enum = [value];
    else if (key === 'oneOf') out.anyOf = toGeminiSchema(value);
    else if (!SCHEMA_KEYS.has(key)) continue;
    else if (key === 'properties' || key === '$defs')
      out[key] = Object.fromEntries(
        Object.entries((value as Record<string, unknown>) ?? {}).map(([name, sub]) => [
          name,
          toGeminiSchema(sub),
        ]),
      );
    else if (key === 'items' || key === 'additionalProperties' || key === 'anyOf' || key === 'prefixItems')
      out[key] = typeof value === 'boolean' ? value : toGeminiSchema(value);
    else out[key] = value;
  }
  return out;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: 'ok' | 'error';
  result?: unknown;
  error?: string;
}

/**
 * Adapts a chintu `ToolDefinition` to an ADK tool. The trusted `ToolContext` is bound per run (never from model
 * arguments; calls that try to supply those keys are rejected), and a failing handler returns `{ error }` so the
 * model can recover.
 */
/**
 * Guardrail hooks around one tool call. `before` returns a refusal (the tool does not run) or null; `after` may
 * annotate a result that carries third-party text (customer messages, transcripts) as untrusted data.
 */
export interface ToolGuardHooks {
  before?: (name: string, args: Record<string, unknown>) => Promise<{ error: string; guardrail: unknown } | null>;
  after?: (name: string, result: unknown) => unknown;
}

export class BusinessTool extends BaseTool {
  constructor(
    private readonly definition: ToolDefinition<any>,
    private readonly ctx: ToolContext,
    private readonly onCall: (record: ToolCallRecord, durationMs: number) => void,
    /** Fired before the handler runs (voice pipelines use it to pick a contextual Silence Killer filler). */
    private readonly onStart?: (name: string) => void,
    private readonly guard?: ToolGuardHooks,
  ) {
    super({ name: definition.name, description: definition.description });
  }

  override _getDeclaration(): FunctionDeclaration {
    const hasParams = Object.keys(this.definition.parameters.properties ?? {}).length > 0;
    return {
      name: this.name,
      description: this.description,
      ...(hasParams ? { parametersJsonSchema: toGeminiSchema(this.definition.parameters) } : {}),
    };
  }

  async runAsync({ args, toolContext }: RunAsyncToolRequest): Promise<unknown> {
    return this.execute(args, toolContext?.functionCallId || `call_${Date.now().toString(36)}`);
  }

  async execute(args: Record<string, unknown>, id: string): Promise<unknown> {
    const started = Date.now();
    const record: ToolCallRecord = { id, name: this.name, arguments: args ?? {}, status: 'ok' };
    this.onStart?.(this.name);
    try {
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new Error('The model returned non-object tool parameters');
      if (Object.keys(args).some((key) => RESERVED_ARGUMENTS.has(key)))
        throw new Error('The model attempted to supply trusted context');
      // Guardrail stage (b): side-effect tools wait for the verdict before running.
      const refusal = this.guard?.before ? await this.guard.before(this.name, args) : null;
      if (refusal) {
        record.status = 'error';
        record.error = refusal.error;
        record.result = refusal;
        return refusal;
      }
      const raw = await this.definition.handler(this.ctx, args);
      // Guardrail stage (c): third-party text in tool output is flagged as data, never dropped.
      const result = this.guard?.after ? this.guard.after(this.name, raw) : raw;
      record.result = result;
      return result && typeof result === 'object' && !Array.isArray(result) ? result : { result };
    } catch (err) {
      record.status = 'error';
      record.error = err instanceof Error ? err.message : 'Tool failed';
      return { error: record.error };
    } finally {
      this.onCall(record, Date.now() - started);
    }
  }
}

// ── runs ────────────────────────────────────────────────────────────────────

export interface AgentRunRequest {
  model: ModelHandle;
  userId: string;
  instruction?: string;
  /** Prior turns, replayed into the fresh session. */
  history?: Content[];
  newMessage: Content;
  tools?: BaseTool[];
  onToolRejected?: (name: string | undefined, code: 'INVALID_ARGUMENT' | 'TOOL_NOT_FOUND') => void;
  maxLlmCalls: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AgentRunOutput {
  text: string;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  groundingMetadata: GroundingMetadata[];
  limitReached: boolean;
}

interface RouterToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface RouterChatReply {
  id?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: string | null; tool_calls?: RouterToolCall[]; reasoning_details?: unknown };
  }>;
}

async function runOpenRouterAgent(
  request: AgentRunRequest,
  model: Extract<ModelHandle, { name: 'openrouter' }>,
): Promise<AgentRunOutput> {
  const tools = (request.tools ?? []).filter((tool) => tool instanceof BusinessTool);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const declarations = tools.map((tool) => {
    const functionDeclaration = tool._getDeclaration();
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: functionDeclaration.parametersJsonSchema ?? { type: 'object', properties: {} },
      },
    };
  });
  const messages: Record<string, unknown>[] = [
    ...(request.instruction ? [{ role: 'system', content: request.instruction }] : []),
    ...[...(request.history ?? []), request.newMessage].map((content) => ({
      role: content.role === 'model' ? 'assistant' : 'user',
      content: (content.parts ?? []).map((part) => part.text ?? '').join(''),
    })),
  ];
  const out: AgentRunOutput = {
    text: '', llmCalls: 0, inputTokens: 0, outputTokens: 0, groundingMetadata: [], limitReached: false,
  };
  const deadline = AbortSignal.timeout(request.timeoutMs ?? MODEL_TIMEOUT_MS);
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
  const runId = randomUUID();
  let costComplete = true;
  let costUsd = 0;
  for (let step = 0; step < request.maxLlmCalls; step++) {
    let reply: RouterChatReply;
    try {
      const response = await model.client.post('chat/completions', {
        model: model.model,
        messages,
        ...(request.maxOutputTokens ? { max_tokens: request.maxOutputTokens } : {}),
        provider: { ...textProviderRouting, ...(declarations.length ? { require_parameters: true } : {}) },
        ...(declarations.length ? { tools: declarations } : {}),
      }, { signal });
      if (!response.ok) throw new ProviderError('Model request failed', 'provider_http_error', response.status);
      reply = await response.json() as RouterChatReply;
    } catch (error) {
      await recordAiSupplierCost({
        attemptKey: `${runId}:${step}:unresolved`,
        provider: 'openrouter', model: model.model, payer: 'd10', source: 'model-request-error', status: 'unknown',
      });
      throw toProviderError(error);
    }
    out.llmCalls++;
    const inputTokens = reply.usage?.prompt_tokens ?? 0;
    const outputTokens = reply.usage?.completion_tokens ?? 0;
    out.inputTokens += inputTokens;
    out.outputTokens += outputTokens;
    const cost = reply.usage?.cost;
    const reported = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
    if (reported) costUsd += cost;
    else costComplete = false;
    await recordAiSupplierCost({
      attemptKey: `${runId}:${step}`,
      provider: 'openrouter',
      model: model.model,
      payer: 'd10',
      source: 'model-usage',
      status: reported ? 'reported' : 'unknown',
      ...(reported ? { costMicros: Math.round(cost * 1_000_000), currency: 'USD' } : {}),
      inputTokens,
      outputTokens,
    });
    const choice = reply.choices?.[0];
    const message = choice?.message;
    if (!message) throw new ProviderError('Model returned no usable content', 'model_error');
    const calls = message.tool_calls ?? [];
    if (!calls.length) {
      if (typeof message.content !== 'string' || !message.content.trim()) {
        throw new ProviderError('Model returned no usable content', 'model_error');
      }
      out.text = message.content;
      if (costComplete) out.costUsd = costUsd;
      return out;
    }
    if (calls.length > 16 || new Set(calls.map((call) => call.id)).size !== calls.length) {
      throw new ProviderError('Model returned invalid tool calls', 'model_error');
    }
    messages.push({ ...message, role: 'assistant' });
    for (const call of calls) {
      const tool = byName.get(call.function?.name);
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(call.function?.arguments ?? '');
      } catch {
        request.onToolRejected?.(tool?.name, 'INVALID_ARGUMENT');
        messages.push({ role: 'tool', tool_call_id: call.id, content: '{"error":"Invalid tool parameters"}' });
        continue;
      }
      signal.throwIfAborted();
      if (!tool) request.onToolRejected?.(undefined, 'TOOL_NOT_FOUND');
      const result = tool ? await tool.execute(args, call.id) : { error: 'Tool unavailable' };
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  out.limitReached = true;
  if (costComplete) out.costUsd = costUsd;
  return out;
}

/** Finish reasons that mean "no usable answer" when nothing else came back. */
const BLOCKED: ReadonlySet<string> = new Set([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
  FinishReason.MALFORMED_FUNCTION_CALL,
  FinishReason.UNEXPECTED_TOOL_CALL,
]);

const textOfEvent = (event: Event) =>
  (event.content?.parts ?? [])
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');

/**
 * One agent invocation on a throwaway in-memory session. Usage comes from each model event's `usageMetadata`:
 * input = prompt + tool-use prompt tokens, output = candidates + thinking tokens.
 */
export async function runAgent(request: AgentRunRequest): Promise<AgentRunOutput> {
  const { model } = request;
  if (model.name === 'openrouter') {
    try {
      return await runOpenRouterAgent(request, model);
    } catch (error) {
      throw toProviderError(error);
    }
  }
  const meter = model.name === 'mock' ? null : getAiCreditMeter();
  const attempt = meter ? randomUUID() : null;
  const provider = model.name === 'vertex-gemini' ? 'google-vertex-ai' : 'google-gemini';
  const instruction = request.instruction;
  const agent = new LlmAgent({
    name: AGENT_NAME,
    model: model.llm,
    // A provider function, so ADK does not treat `{…}` in business names or prompts as state placeholders.
    ...(instruction ? { instruction: () => instruction } : {}),
    tools: request.tools ?? [],
    generateContentConfig: {
      // Temperature is left at the default: Google strongly recommends 1.0 for Gemini 3 (lower can loop).
      ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}),
      ...(model.name !== 'mock' ? { thinkingConfig: { thinkingLevel: ThinkingLevel[THINKING_LEVEL] } } : {}),
    },
    disallowTransferToParent: true,
    disallowTransferToPeers: true,
  });
  const runner = new InMemoryRunner({ agent, appName: APP_NAME });
  const session = await runner.sessionService.createSession({ appName: APP_NAME, userId: request.userId });
  for (const content of request.history ?? []) {
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'history',
        author: content.role === 'user' ? 'user' : AGENT_NAME,
        content,
      }),
    });
  }

  const timeout = AbortSignal.timeout(request.timeoutMs ?? MODEL_TIMEOUT_MS);
  const abortSignal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const out: AgentRunOutput = {
    text: '',
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    groundingMetadata: [],
    limitReached: false,
  };
  let cost: number | undefined = model.name === 'mock' ? 0 : undefined;
  let lastFinish: string | undefined;

  try {
    for await (const event of runner.runAsync({
      userId: request.userId,
      sessionId: session.id,
      newMessage: request.newMessage,
      runConfig: { maxLlmCalls: request.maxLlmCalls, streamingMode: StreamingMode.NONE },
      abortSignal,
    })) {
      if (event.errorCode) {
        if (/llm.?calls/i.test(`${event.errorCode} ${event.errorMessage ?? ''}`)) {
          out.limitReached = true;
          break;
        }
        const code = String(event.errorCode).toUpperCase();
        if (abortSignal.aborted || code === 'INVOCATION_ABORTED')
          throw new ProviderError('Model request timed out', 'timeout');
        if (code === 'UNKNOWN_ERROR') throw new ProviderError('Model request failed', 'transport_error');
        if (/^[45]\d{2}$/.test(code))
          throw new ProviderError('Model request failed', 'provider_http_error', Number(code));
        throw new ProviderError('Model request failed', 'model_error');
      }
      if (event.author !== AGENT_NAME) continue;
      if (event.usageMetadata) {
        const u = event.usageMetadata;
        const input = (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0);
        const output = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
        out.llmCalls += 1;
        out.inputTokens += input;
        out.outputTokens += output;
        if (model.name !== 'mock') {
          const c = computeCostUsd(model.model, {
            input,
            cachedInput: u.cachedContentTokenCount ?? 0,
            output,
          });
          if (c !== undefined) cost = (cost ?? 0) + c;
          if (meter && attempt) {
            const costMicros = c === undefined ? 0 : Math.round(c * 1_000_000);
            await recordAiSupplierCost(
              {
                attemptKey: `${attempt}:${out.llmCalls}`,
                provider,
                model: model.model,
                payer: 'd10',
                source: 'model-usage',
                status: costMicros > 0 ? 'estimated' : 'unknown',
                ...(costMicros > 0 ? { costMicros, currency: 'USD' } : {}),
                inputTokens: input,
                outputTokens: output,
                cachedInputTokens: u.cachedContentTokenCount,
                reasoningTokens: u.thoughtsTokenCount,
              },
              meter,
            );
          }
        }
      }
      if (event.groundingMetadata) out.groundingMetadata.push(event.groundingMetadata);
      if (event.finishReason) lastFinish = event.finishReason;
      if (isFinalResponse(event)) {
        const text = textOfEvent(event);
        if (text) out.text = text;
      }
    }
    if (abortSignal.aborted) throw new ProviderError('Model request timed out', 'timeout');
  } catch (err) {
    if (isLlmCallsLimitExceededError(err)) out.limitReached = true;
    else {
      if (meter && attempt)
        await recordAiSupplierCost(
          {
            attemptKey: `${attempt}:unresolved`,
            provider,
            model: model.model,
            payer: 'd10',
            source: 'model-request-error',
            status: 'unknown',
          },
          meter,
        );
      throw toProviderError(err);
    }
  }

  if (!out.text && !out.limitReached && lastFinish && BLOCKED.has(lastFinish))
    throw new ProviderError('Model returned no usable content', `finish_${lastFinish.toLowerCase()}`);
  out.costUsd = cost;
  return out;
}

/** A single, tool-free model call (used by business-profiler for extraction). */
export async function generateText(input: {
  system: string;
  prompt: string;
  maxTokens?: number;
  signal?: AbortSignal;
  model?: ModelHandle;
}): Promise<{ text: string; model: string; costUsd?: number }> {
  const model = input.model ?? createModelFromEnv();
  const result = await runAgent({
    model,
    userId: 'system',
    instruction: input.system,
    newMessage: { role: 'user', parts: [{ text: input.prompt }] },
    maxLlmCalls: 1,
    maxOutputTokens: input.maxTokens,
    signal: input.signal,
  });
  return { text: result.text, model: model.model, costUsd: result.costUsd };
}
