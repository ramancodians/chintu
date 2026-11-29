import type { AiModelLevel } from '../../config/ai-models';

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string as returned by the model. */
  arguments: string;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

/** Minimal JSON-schema object for tool parameters. */
export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, unknown>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

/**
 * Trusted, server-derived context. Never taken from model arguments: the engine
 * rejects tool calls that try to supply these keys (same rule as the reference).
 */
export interface ToolContext {
  userId: string;
  businessId: string | null;
  /** Live phone call this run belongs to (set by the calling channel). Enables call-only tools like ask_keypad. */
  callId?: string | null;
}

export interface ToolDefinition<Args = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
  handler: (ctx: ToolContext, args: Args) => Promise<unknown> | unknown;
  /**
   * The tool calls, messages, pays or schedules (Guardrail Agent gates it before it runs). When omitted, the name
   * decides: prepare_/send_/call_/create_/run_/… are side effects, get_/list_/search_ are reads.
   */
  sideEffect?: boolean;
}

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  model: string;
  /** USD supplier cost when the model provider supplies it. */
  costUsd?: number;
}

export interface AiRunInput {
  messages: ChatMessage[];
  system?: string;
  userId: string;
  businessId?: string | null;
  modelLevel?: AiModelLevel;
  /** Caller surface, recorded on AiRun (e.g. "api", "messages", "calling"). */
  channel?: string;
  /** Live call id when the agent is on a phone call (enables ask_keypad). Server-derived, never from the model. */
  callId?: string | null;
  /** Restrict to a subset of registered tools by name; omit for all. */
  tools?: string[];
  maxSteps?: number;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  /** Called as each tool call starts (e.g. Silence Killer `onToolCallStart` on a voice call). */
  onToolCallStart?: (toolName: string) => void;
  /** Who is driving this run, for Guardrail events (default: the user; organiser runs pass agent "organiser"). */
  actorAgentId?: string;
}

export interface AiToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: 'ok' | 'error';
  result?: unknown;
  error?: string;
}

export interface AiRunResult {
  /** Internal usage-record reference when persistence is available. */
  runId?: string;
  content: string;
  toolCalls: AiToolCallRecord[];
  usage: AiUsage;
  /** Number of model calls made. */
  steps: number;
  status: 'ok' | 'step_limit';
  /** Present when the Guardrail Agent warned or blocked this run (block: content is the safe reply). */
  guardrail?: { verdict: 'warn' | 'block'; categories: string[]; reason: string; event_id?: string };
}
