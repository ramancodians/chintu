/**
 * Google ADK (`@google/adk`) glue: model selection, the business-tool adapter, one-shot agent runs and errors.
 * Every model call in d10-lite goes through `runAgent()` here: an `LlmAgent` on a fresh in-memory session, so the
 * process keeps no conversation state between runs (callers pass history in, as before).
 */
import {
  BaseLlm,
  BaseTool,
  createEvent,
  Gemini,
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
import { getAiCreditMeter, recordAiSupplierCost } from '../ai-credits/metering';
import { computeCostUsd, DEFAULT_MODEL, MODEL_TIMEOUT_MS, THINKING_LEVEL } from './config';
import type { ToolContext, ToolDefinition } from './types';

setLogLevel(LogLevel.WARN);

const APP_NAME = 'd10-lite';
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

export interface ModelHandle {
  /** `vertex-gemini` (Vertex AI, ADC), `gemini` (Gemini API key) or `mock` (offline). */
  readonly name: 'vertex-gemini' | 'gemini' | 'mock';
  readonly model: string;
  readonly llm: BaseLlm;
}

/**
 * Gemini on Vertex AI when VERTEX_PROJECT is set (auth = Application Default Credentials, e.g. the VM's attached
 * service account; no key files), else Gemini API when GEMINI_API_KEY is set, else the offline mock. Both are read
 * from these d10-lite-specific names and passed explicitly, so a machine-wide GOOGLE_API_KEY / GOOGLE_CLOUD_PROJECT
 * is never picked up.
 */
export function createModelFromEnv(env: Record<string, string | undefined> = process.env): ModelHandle {
  const model = env.AI_MODEL?.trim() || DEFAULT_MODEL;
  const project = env.VERTEX_PROJECT?.trim();
  if (project) {
    // Gemini 3.x on Vertex is served from the global endpoint.
    return {
      name: 'vertex-gemini',
      model,
      llm: new Gemini({ model, vertexai: true, project, location: 'global' }),
    };
  }
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) return createMockModel();
  return { name: 'gemini', model, llm: new Gemini({ model, apiKey, vertexai: false }) };
}

const approxTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Offline, deterministic ADK model used when GEMINI_API_KEY is unset.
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

export function createMockModel(): ModelHandle {
  return { name: 'mock', model: 'mock-echo', llm: new MockLlm() };
}

// ── tools ───────────────────────────────────────────────────────────────────

/** Trusted identifiers the model must never supply (mirrors the ai.dentnode.com runner). */
const RESERVED_ARGUMENTS = new Set([
  'business_id',
  'businessId',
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
 * Adapts a d10-lite `ToolDefinition` to an ADK tool. The trusted `ToolContext` is bound per run (never from model
 * arguments; calls that try to supply those keys are rejected), and a failing handler returns `{ error }` so the
 * model can recover.
 */
export class BusinessTool extends BaseTool {
  constructor(
    private readonly definition: ToolDefinition<any>,
    private readonly ctx: ToolContext,
    private readonly onCall: (record: ToolCallRecord) => void,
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
    const id = toolContext?.functionCallId || `call_${Date.now().toString(36)}`;
    const record: ToolCallRecord = { id, name: this.name, arguments: args ?? {}, status: 'ok' };
    try {
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new Error('The model returned non-object tool parameters');
      if (Object.keys(args).some((key) => RESERVED_ARGUMENTS.has(key)))
        throw new Error('The model attempted to supply trusted context');
      const result = await this.definition.handler(this.ctx, args);
      record.result = result;
      this.onCall(record);
      return result && typeof result === 'object' && !Array.isArray(result) ? result : { result };
    } catch (err) {
      record.status = 'error';
      record.error = err instanceof Error ? err.message : 'Tool failed';
      this.onCall(record);
      return { error: record.error };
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
