export const GUARDRAIL_CATEGORIES = [
  'prompt_injection',
  'abuse',
  'harassment',
  'off_topic_personal',
  'unknown_recipient',
  'spam',
  'sexual',
  'impersonation',
  'data_exfiltration',
  'other',
] as const;
export type GuardrailCategory = (typeof GUARDRAIL_CATEGORIES)[number];

export type GuardrailVerdictKind = 'allow' | 'warn' | 'block';

/**
 * Where the check runs. agent_input = a user/organiser turn entering an agent; tool_call = an agent tool with side
 * effects; tool_output = third-party content entering context; mcp_prepare / mcp_commit = MCP writes;
 * outbound_call / outbound_message = direct service sends (REST, workers); call_turn = one live-call utterance.
 */
export type GuardrailStage =
  | 'agent_input'
  | 'tool_call'
  | 'tool_output'
  | 'mcp_prepare'
  | 'mcp_commit'
  | 'outbound_call'
  | 'outbound_message'
  | 'call_turn';

export interface GuardrailActor {
  type: 'user' | 'agent' | 'mcp_client' | 'system';
  userId?: string | null;
  /** Agent id (assistant, organiser, data-gatherer …) or MCP client id. */
  agentId?: string | null;
}

export interface GuardrailCheckInput {
  businessId: string | null | undefined;
  actor: GuardrailActor;
  stage: GuardrailStage;
  /** Free text: the user's message, the message body, the call's spoken purpose, a tool output. */
  content?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  /** MCP operation action (CALL_START, MESSAGE_SEND …) when known. */
  action?: string;
  /** Explicit recipient. Otherwise taken from toolArgs (to_number, to_phone, contact_phone, phone, conversation_id). */
  recipient?: { phone: string; channel: 'call' | 'message' };
  /** 'rules' skips the LLM (commit re-checks, reads). Default: rules, then the LLM when inconclusive. */
  mode?: 'rules' | 'full';
  /** Content is third-party (customer text, transcript, web page, tool output): scan for injection, never block. */
  untrusted?: boolean;
}

export interface GuardrailVerdict {
  verdict: GuardrailVerdictKind;
  categories: GuardrailCategory[];
  reason: string;
  /** Polite reply the agent should give instead (always set for block). */
  safe_reply: string | null;
  layer: 'disabled' | 'rules' | 'llm' | 'rules+llm';
  llm: 'skipped' | 'unavailable' | 'ok' | 'timeout' | 'error';
  latencyMs: number;
  eventId?: string;
}

export interface ClassifierResult {
  verdict: GuardrailVerdictKind;
  categories: GuardrailCategory[];
  reason: string;
  safe_reply: string | null;
}
