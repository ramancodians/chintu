/**
 * `ask_keypad`: the tool any voice agent calls instead of trusting the caller's spoken answer.
 * Form spec in → { status: answered | no_input | reserved, value, label, digits, attempts } out.
 */
import type { JsonSchemaObject, ToolDefinition } from '../ai/types';
import { IVR_AGENT_CONFIG as CFG } from './config';
import type { KeypadResult } from './forms';
import { keypadForCall } from './runtime';

/** Flat (top-level object) schema so every tool-calling provider accepts it; per-type fields are filtered. */
export const ASK_KEYPAD_PARAMETERS = {
  type: 'object',
  required: ['type', 'question'],
  properties: {
    type: {
      type: 'string',
      enum: ['confirm', 'choice', 'number', 'date', 'rating'],
      description:
        'confirm = yes(1)/no(2); choice = up to 8 options on keys 1-8; number = digits ended by # (quantity, pincode, phone, amount, time HHMM); date = 1 aaj / 2 kal / 3 parson / 4 other date (DDMM); rating = 1-5.',
    },
    question: {
      type: 'string',
      description: `Short Hinglish question, max ${CFG.maxQuestionChars} chars. Do not list the keys; they are added automatically.`,
    },
    options: {
      type: 'array',
      items: { type: 'string' },
      description: `choice only: 2-${CFG.maxOptions} short option labels, in key order 1..8.`,
    },
    yes_label: { type: 'string', description: 'confirm only, default "Haan".' },
    no_label: { type: 'string', description: 'confirm only, default "Na".' },
    purpose: {
      type: 'string',
      enum: ['quantity', 'pincode', 'phone', 'amount', 'time', 'other'],
      description: 'number only: sets sensible lengths (pincode 6, phone 10-12, time 4 = HHMM).',
    },
    min_length: { type: 'integer', description: 'number only.' },
    max_length: { type: 'integer', description: 'number only.' },
    quick_picks: { type: 'boolean', description: 'date only, default true.' },
    retries: { type: 'integer', description: `Re-prompts after a wrong key / silence (default ${CFG.retries}).` },
    timeout_seconds: { type: 'integer', description: 'Seconds to wait for keys after the prompt.' },
  },
  additionalProperties: false,
} as const satisfies JsonSchemaObject;

const FIELDS: Record<string, string[]> = {
  confirm: ['yes_label', 'no_label'],
  choice: ['options'],
  number: ['purpose', 'min_length', 'max_length'],
  date: ['quick_picks'],
  rating: [],
};

/** Keep only the fields that belong to the chosen form type (models often send extras). */
export function toFormSpec(args: Record<string, unknown>): Record<string, unknown> {
  const type = String(args.type ?? '');
  const keep = ['type', 'question', 'retries', 'timeout_seconds', ...(FIELDS[type] ?? [])];
  return Object.fromEntries(Object.entries(args).filter(([key, value]) => keep.includes(key) && value != null));
}

export const ASK_KEYPAD_DESCRIPTION =
  'Ask the caller to answer with phone keys (DTMF) instead of speech. Use for every yes/no, confirmation, choice, number, date, amount or rating on a call. Plays the question with auto-generated key lines, collects and validates the keys, retries, and returns {status: answered|no_input|reserved, value, label, digits, attempts}. reserved=opt_out means the caller pressed 9 to stop: honour it. reserved=voice means they pressed * to talk instead.';

/** Agent-facing view of a KeypadResult. */
export const toToolResult = (result: KeypadResult) => ({
  status: result.status,
  value: result.value,
  label: result.label,
  digits: result.digits,
  attempts: result.attempts,
  ...(result.reserved ? { reserved: result.reserved } : {}),
  ...(result.reason ? { reason: result.reason } : {}),
  form_id: result.formId,
});

/**
 * Registry entry for the shared ai engine. The call comes only from the trusted ToolContext (`ctx.callId`, set by
 * the calling channel), never from model arguments; without a live call the tool refuses.
 */
export const askKeypadTool: ToolDefinition<Record<string, unknown>> = {
  name: 'ask_keypad',
  description: ASK_KEYPAD_DESCRIPTION,
  parameters: ASK_KEYPAD_PARAMETERS,
  // Read-only input collection: the Guardrail must never treat it as a side effect.
  sideEffect: false,
  async handler(ctx, args) {
    const keypad = ctx.callId ? keypadForCall(ctx.callId) : undefined;
    if (!keypad) throw new Error('ask_keypad is only available while the agent is on a live call.');
    return toToolResult(await keypad.ask(toFormSpec(args)));
  },
};
