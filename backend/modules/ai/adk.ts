/**
 * Google ADK (`@google/adk`) glue: model selection, the business-tool adapter, one-shot agent runs and errors.
 * Every model call in chintu goes through `runAgent()` here: an `LlmAgent` on a fresh in-memory session, so the
 * process keeps no conversation state between runs (callers pass history in, as before).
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
  FinishReason,
  type Content,
  type FunctionDeclaration,
  type GenerateContentResponseUsageMetadata,
  type GroundingMetadata,
  type Part,
} from '@google/genai';
import { randomUUID } from 'node:crypto';
import { getAiCreditMeter, recordAiSupplierCost } from '../ai-credits/metering';
import {
  computeCostUsd,
  DEFAULT_MODEL,
  MODEL_TIMEOUT_MS,
  OPENROUTER_CHAT_URL,
  OPENROUTER_PROVIDER_ROUTING,
} from './config';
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
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
    return new ProviderError('Model request timed out', 'timeout');
  return new ProviderError('Model request failed', 'transport_error');
}

// ── models ──────────────────────────────────────────────────────────────────

export interface ModelHandle {
  /** `openrouter` (DeepSeek via OpenRouter, OPENROUTER_API_KEY) or `mock` (offline). */
  readonly name: 'openrouter' | 'mock';
  readonly model: string;
  readonly llm: BaseLlm;
}

export function openRouterApiKey(env: Record<string, string | undefined> = process.env): string | undefined {
  return env.OPENROUTER_API_KEY?.trim() || undefined;
}

/**
 * OpenRouter (DeepSeek v4.1 Flash by default, cheapest tool-capable provider) when OPENROUTER_API_KEY is set, else
 * the offline mock. Gemini is not an agent LLM any more (it only does TTS and image generation in their modules).
 */
export function createModelFromEnv(env: Record<string, string | undefined> = process.env): ModelHandle {
  const model = env.AI_MODEL?.trim() || DEFAULT_MODEL;
  const apiKey = openRouterApiKey(env);
  if (!apiKey) return createMockModel();
  return { name: 'openrouter', model, llm: new OpenRouterLlm(model, apiKey) };
}

// ── OpenRouter ──────────────────────────────────────────────────────────────

export interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** USD actually charged (returned because we send `usage: { include: true }`). */
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface OpenRouterMessage {
  role: string;
  content?: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  reasoning?: string | null;
  reasoning_details?: unknown[];
  annotations?: Array<{
    type: string;
    url_citation?: { url: string; title?: string; content?: string; start_index?: number; end_index?: number };
  }>;
}

export interface OpenRouterChatResponse {
  id?: string;
  /** Upstream provider OpenRouter routed to (e.g. "Baidu"). */
  provider?: string;
  model?: string;
  choices?: Array<{ finish_reason?: string | null; message?: OpenRouterMessage }>;
  usage?: OpenRouterUsage;
  error?: { code?: number | string; message?: string };
}

/**
 * One OpenRouter chat completion with plain fetch. Always sends the cheapest-provider routing and asks for the real
 * cost back. Throws a sanitized ProviderError (never the provider body).
 */
export async function openRouterChat(
  apiKey: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<OpenRouterChatResponse> {
  const res = await fetch(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'Chintu' },
    body: JSON.stringify({ provider: OPENROUTER_PROVIDER_ROUTING, usage: { include: true }, ...body }),
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderError('Model request failed', 'provider_http_error', res.status);
  }
  const json = (await res.json()) as OpenRouterChatResponse;
  if (json.error) {
    const code = Number(json.error.code);
    throw new ProviderError('Model request failed', 'provider_http_error', Number.isFinite(code) ? code : 502);
  }
  return json;
}

export function openRouterUsageMetadata(usage: OpenRouterUsage | undefined): GenerateContentResponseUsageMetadata {
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens ?? 0;
  return {
    promptTokenCount: usage?.prompt_tokens ?? 0,
    cachedContentTokenCount: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    candidatesTokenCount: Math.max(0, (usage?.completion_tokens ?? 0) - reasoning),
    thoughtsTokenCount: reasoning,
  };
}

/** Gemini `Schema` (uppercase types) → JSON Schema; `parametersJsonSchema` is already JSON Schema. */
function lowerSchemaTypes(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(lowerSchemaTypes);
  if (!schema || typeof schema !== 'object') return schema;
  return Object.fromEntries(
    Object.entries(schema as Record<string, unknown>).map(([k, v]) => [
      k,
      k === 'type' && typeof v === 'string' ? v.toLowerCase() : lowerSchemaTypes(v),
    ]),
  );
}

const textOfParts = (parts: Part[]) =>
  parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');

function systemText(instruction: unknown): string {
  if (!instruction) return '';
  if (typeof instruction === 'string') return instruction;
  if (Array.isArray(instruction))
    return instruction.map((p) => (typeof p === 'string' ? p : ((p as Part).text ?? ''))).join('\n');
  return textOfParts(((instruction as Content).parts ?? []) as Part[]);
}

/** ADK request (contents, system instruction, function declarations) → OpenAI chat `messages` + `tools`. */
export function toOpenAiChat(request: LlmRequest): { messages: unknown[]; tools: unknown[] } {
  const messages: unknown[] = [];
  const system = systemText(request.config?.systemInstruction);
  if (system) messages.push({ role: 'system', content: system });
  for (const content of request.contents ?? []) {
    const parts = content.parts ?? [];
    if (content.role === 'model') {
      const text = textOfParts(parts);
      const toolCalls: OpenAiToolCall[] = parts
        .filter((p) => p.functionCall)
        .map((p, i) => ({
          id: p.functionCall!.id || `call_${i}`,
          type: 'function',
          function: { name: p.functionCall!.name ?? '', arguments: JSON.stringify(p.functionCall!.args ?? {}) },
        }));
      if (!text && !toolCalls.length) continue;
      const message: Record<string, unknown> = { role: 'assistant', content: text || null };
      if (toolCalls.length) message.tool_calls = toolCalls;
      // Reasoning details travel in a thought part's signature so tool turns can hand them back unchanged.
      const signature = parts.find((p) => p.thought && p.thoughtSignature)?.thoughtSignature;
      if (signature) {
        try {
          message.reasoning_details = JSON.parse(signature);
        } catch {
          /* not ours */
        }
      }
      messages.push(message);
    } else {
      for (const p of parts) {
        if (!p.functionResponse) continue;
        messages.push({
          role: 'tool',
          tool_call_id: p.functionResponse.id ?? '',
          content: JSON.stringify(p.functionResponse.response ?? null),
        });
      }
      const text = textOfParts(parts);
      if (text) messages.push({ role: 'user', content: text });
    }
  }
  const declarations = ((request.config?.tools ?? []) as unknown[]).flatMap(
    (t) => (t as { functionDeclarations?: FunctionDeclaration[] }).functionDeclarations ?? [],
  );
  const tools = declarations
    .filter((d) => d.name)
    .map((d) => ({
      type: 'function',
      function: {
        name: d.name,
        description: d.description ?? '',
        parameters: d.parametersJsonSchema ??
          (d.parameters ? lowerSchemaTypes(d.parameters) : undefined) ?? { type: 'object', properties: {} },
      },
    }));
  return { messages, tools };
}

const FINISH: Record<string, FinishReason> = {
  stop: FinishReason.STOP,
  tool_calls: FinishReason.STOP,
  length: FinishReason.MAX_TOKENS,
  content_filter: FinishReason.SAFETY,
};

/** OpenAI chat response (text + tool_calls) → ADK LlmResponse with functionCall parts and usageMetadata. */
export function fromOpenAiChat(json: OpenRouterChatResponse): LlmResponse {
  const choice = json.choices?.[0];
  const message = choice?.message;
  const parts: Part[] = [];
  if (message?.reasoning_details?.length)
    parts.push({
      text: message.reasoning ?? '',
      thought: true,
      thoughtSignature: JSON.stringify(message.reasoning_details),
    });
  if (message?.content) parts.push({ text: message.content });
  for (const call of message?.tool_calls ?? []) {
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(call.function.arguments || '{}');
      args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
    } catch {
      args = {};
    }
    parts.push({ functionCall: { id: call.id, name: call.function.name, args } });
  }
  const finish = choice?.finish_reason ?? undefined;
  return {
    content: { role: 'model', parts },
    usageMetadata: openRouterUsageMetadata(json.usage),
    finishReason: finish ? (FINISH[finish] ?? FinishReason.OTHER) : FinishReason.STOP,
    turnComplete: true,
    customMetadata: {
      ...(typeof json.usage?.cost === 'number' ? { costUsd: json.usage.cost } : {}),
      ...(json.provider ? { upstreamProvider: json.provider } : {}),
    },
  };
}

/** ADK model on OpenRouter's OpenAI-compatible chat completions API (plain fetch, no SDK). */
export class OpenRouterLlm extends BaseLlm {
  constructor(
    model: string,
    private readonly apiKey: string,
  ) {
    super({ model });
  }

  async *generateContentAsync(
    request: LlmRequest,
    _stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    const { messages, tools } = toOpenAiChat(request);
    const maxTokens = request.config?.maxOutputTokens;
    const json = await openRouterChat(
      this.apiKey,
      {
        model: this.model,
        messages,
        ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
      },
      abortSignal,
    );
    yield fromOpenAiChat(json);
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('OpenRouter models do not support live connections');
  }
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
 * Adapts a chintu `ToolDefinition` to an ADK tool. The trusted `ToolContext` is bound per run (never from model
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
  /** Upstream providers OpenRouter routed to, one per model call (e.g. "Baidu"). */
  upstreamProviders: string[];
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
  const provider = model.name === 'openrouter' ? 'openrouter' : 'mock';
  const instruction = request.instruction;
  const agent = new LlmAgent({
    name: AGENT_NAME,
    model: model.llm,
    // A provider function, so ADK does not treat `{…}` in business names or prompts as state placeholders.
    ...(instruction ? { instruction: () => instruction } : {}),
    tools: request.tools ?? [],
    generateContentConfig: {
      ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}),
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
    upstreamProviders: [],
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
          const meta = event.customMetadata ?? {};
          if (typeof meta.upstreamProvider === 'string') out.upstreamProviders.push(meta.upstreamProvider);
          // Prefer the cost OpenRouter reports; fall back to the MODEL_PRICES estimate.
          const reported = typeof meta.costUsd === 'number' ? meta.costUsd : undefined;
          const c =
            reported ??
            computeCostUsd(model.model, {
              input,
              cachedInput: u.cachedContentTokenCount ?? 0,
              output,
            });
          if (c !== undefined) cost = (cost ?? 0) + c;
          if (meter && attempt) {
            const costMicros = c === undefined ? 0 : Math.round(c * 1_000_000);
            const status =
              reported !== undefined
                ? costMicros > 0
                  ? 'reported'
                  : 'zero'
                : costMicros > 0
                  ? 'estimated'
                  : 'unknown';
            await recordAiSupplierCost(
              {
                attemptKey: `${attempt}:${out.llmCalls}`,
                provider,
                model: model.model,
                payer: 'd10',
                source: 'model-usage',
                status,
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
  out.costUsd = cost === undefined ? undefined : Math.round(cost * 1e10) / 1e10;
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
