/**
 * Guardrail Agent policy. Hardcoded on purpose (Raman's rule: no env-var sprawl). Change the numbers here and
 * redeploy; `get_guardrail_policy` returns this object so MCP clients can see the live policy.
 */
import { openRouterModels } from '../../config/ai-models';

export const GUARDRAIL_CONFIG = {
  /** Global kill switch. false = every check returns allow and nothing is recorded. */
  enabled: true,
  llm: {
    /** Layer 2 classifier. Skipped automatically when OPENROUTER_API_KEY is unset (offline/dev). */
    enabled: true,
    model: openRouterModels.text.fast,
    /** Hard cap on classifier latency. On timeout: reads fail open, outbound to unknown recipients fails closed. */
    timeoutMs: 4_000,
    maxOutputTokens: 300,
    /** Characters of content sent to the classifier. */
    maxContentChars: 6_000,
  },
  rateLimits: {
    business: {
      callsPerHour: 30,
      callsPerDay: 200,
      messagesPerHour: 120,
      messagesPerDay: 1_000,
      /** Mass-dial guard: distinct numbers called or messaged per hour (unknown numbers are blocked outright). */
      distinctRecipientsPerHour: 25,
    },
    recipient: {
      /** Repeated-call guard: outbound calls to one number. */
      callsPerDay: 3,
      callsPerWeek: 8,
      messagesPerDay: 10,
    },
  },
  quietHours: {
    /** Outbound to customers/leads only between these local hours (24h, [start, end)). Team members are exempt. */
    startHour: 9,
    endHour: 21,
    timezone: 'Asia/Kolkata',
  },
  /** A message body to a non-team recipient carrying this many distinct phone numbers is treated as data exfiltration. */
  exfiltrationPhoneThreshold: 3,
  /** Characters of (phone-masked) content stored on a GuardrailEvent. */
  excerptChars: 280,
} as const;

/**
 * MCP operation actions that reach people outside the business (call, message, campaign, payment link …). Their
 * prepare and commit are always checked; commit runs rules only (the prepare already ran the classifier on the same
 * payload-hash-bound command).
 */
export const OUTBOUND_ACTIONS: ReadonlySet<string> = new Set([
  'CALL_START',
  'MESSAGE_SEND',
  'BOOKING_MESSAGE',
  'COMMUNICATION_CAMPAIGN_SEND',
  'REVIEW_REQUEST',
  'PAYMENT_LINK_CREATE',
  'CALLBACK_TASK',
  'SCHEDULED_JOB_CREATE',
  'SCHEDULED_JOB_UPDATE',
  'OWNER_SOCIAL_POST',
  'WHATSAPP_STATUS_DRAFT',
]);

/** Actions that place a phone call (vs. a written message) — used for per-channel rate limits. */
export const CALL_ACTIONS: ReadonlySet<string> = new Set(['CALL_START', 'CALLBACK_TASK']);

/** Tool names that only read (ask_keypad only collects caller input). Everything else side-effect-shaped is gated. */
export const READ_TOOL_PATTERN = /^(get_|list_|search_|read_|find_|describe_|estimate_|preview_|ask_keypad$)/;
export const SIDE_EFFECT_TOOL_PATTERN =
  /^(prepare_|commit_|run_|send_|call_|start_|create_|update_|delete_|schedule_|dial_|organiser_(create|update|delete))/;

/** Tools that reach a person outside the business (recipient, rate-limit and quiet-hour checks apply). */
export const OUTBOUND_TOOL_PATTERN =
  /(outbound_call|message_send|booking_message|campaign_send|review_request|payment_link|callback_task|scheduled_job|organiser_(create|update)|send_|call_|dial|sms|whatsapp_message|notify)/;
