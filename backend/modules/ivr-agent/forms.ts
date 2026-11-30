/**
 * Keypad (DTMF) form spec, builder and evaluator. Pure functions, no I/O.
 * Form types: confirm (1 yes / 2 no), choice (1-8), number (digits + #), date (quick picks / DDMM), rating (1-5).
 * Reserved on every form: 9 = opt out, 0 = repeat, * = switch back to voice. Never assigned to an option.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  FIXED_FRAGMENTS,
  IVR_AGENT_CONFIG as CFG,
  optionLine,
  RESERVED_KEYS,
  SEEDED_LABELS,
  type ReservedAction,
} from './config';

const question = z.string().trim().min(2).max(CFG.maxQuestionChars).describe('Short Hinglish question.');
const label = z.string().trim().min(1).max(CFG.maxLabelChars);
const common = {
  question,
  retries: z.number().int().min(0).max(CFG.maxRetries).optional().describe(`Re-prompts (default ${CFG.retries}).`),
  timeout_seconds: z.number().int().min(3).max(CFG.maxTimeoutSeconds).optional(),
};

export const keypadFormSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('confirm'),
      ...common,
      yes_label: label.optional().describe('Default "Haan".'),
      no_label: label.optional().describe('Default "Na".'),
    })
    .strict(),
  z
    .object({
      type: z.literal('choice'),
      ...common,
      options: z.array(label).min(2).max(CFG.maxOptions).describe('Up to 8 options, mapped to keys 1-8.'),
    })
    .strict(),
  z
    .object({
      type: z.literal('number'),
      ...common,
      purpose: z.enum(['quantity', 'pincode', 'phone', 'amount', 'time', 'other']).optional(),
      min_length: z.number().int().min(1).max(CFG.maxNumberLength).optional(),
      max_length: z.number().int().min(1).max(CFG.maxNumberLength).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('date'),
      ...common,
      quick_picks: z.boolean().optional().describe('1 aaj, 2 kal, 3 parson, 4 other date (default true).'),
    })
    .strict(),
  z.object({ type: z.literal('rating'), ...common }).strict(),
]);
export type KeypadFormSpec = z.infer<typeof keypadFormSchema>;
export type KeypadFormType = KeypadFormSpec['type'];

export interface KeypadKey {
  digit: string;
  label: string;
  value: unknown;
}

/** One spoken piece. `fixed` pieces are pre-generated; `dynamic` ones are synthesized live and cached by hash. */
export interface PromptSegment {
  text: string;
  fixed: boolean;
}

export type FormStage = 'main' | 'date_digits';

export interface KeypadForm {
  type: KeypadFormType;
  question: string;
  retries: number;
  timeoutSeconds: number;
  /** Single key per answer, or a digit sequence ended by # / max length / timeout. */
  mode: 'single' | 'sequence';
  keys: KeypadKey[];
  minLength: number;
  maxLength: number;
  purpose?: string;
  quickPicks: boolean;
}

export type Evaluation =
  | { kind: 'answered'; value: unknown; label: string }
  | { kind: 'reserved'; reserved: ReservedAction }
  | { kind: 'repeat' }
  | { kind: 'invalid' }
  | { kind: 'next_stage'; stage: FormStage };

export interface KeypadResult {
  formId: string;
  callId: string;
  type: KeypadFormType;
  question: string;
  status: 'answered' | 'no_input' | 'reserved';
  value: unknown;
  label: string | null;
  digits: string;
  attempts: number;
  reserved?: ReservedAction;
  reason?: 'timeout' | 'invalid' | 'cancelled' | 'audio_unavailable';
  durationMs: number;
}

const NUMBER_LENGTHS: Record<string, [number, number]> = {
  pincode: [6, 6],
  phone: [10, 12],
  time: [4, 4],
  quantity: [1, 4],
  amount: [1, 7],
  other: [1, CFG.maxNumberLength],
};

export function parseKeypadForm(input: unknown): KeypadForm {
  const spec = keypadFormSchema.parse(input);
  const base = {
    type: spec.type,
    question: spec.question,
    retries: spec.retries ?? CFG.retries,
    quickPicks: false,
    minLength: 1,
    maxLength: 1,
  };
  const single = spec.timeout_seconds ?? CFG.digitTimeoutSeconds;
  switch (spec.type) {
    case 'confirm':
      return {
        ...base,
        mode: 'single',
        timeoutSeconds: single,
        keys: [
          { digit: '1', label: spec.yes_label ?? 'Haan', value: true },
          { digit: '2', label: spec.no_label ?? 'Na', value: false },
        ],
      };
    case 'choice':
      return {
        ...base,
        mode: 'single',
        timeoutSeconds: single,
        keys: spec.options.map((option, i) => ({ digit: String(i + 1), label: option, value: option })),
      };
    case 'rating':
      return {
        ...base,
        mode: 'single',
        timeoutSeconds: single,
        keys: [1, 2, 3, 4, 5].map((n) => ({ digit: String(n), label: `${n}`, value: n })),
      };
    case 'date': {
      const quickPicks = spec.quick_picks ?? true;
      return {
        ...base,
        quickPicks,
        mode: quickPicks ? 'single' : 'sequence',
        minLength: quickPicks ? 1 : 4,
        maxLength: quickPicks ? 1 : 4,
        timeoutSeconds: spec.timeout_seconds ?? (quickPicks ? single : CFG.sequenceTimeoutSeconds),
        keys: quickPicks
          ? [
              { digit: '1', label: 'Aaj', value: 0 },
              { digit: '2', label: 'Kal', value: 1 },
              { digit: '3', label: 'Parson', value: 2 },
              { digit: '4', label: 'Koi aur tareekh', value: 'other' },
            ]
          : [],
      };
    }
    case 'number': {
      const [min, max] = NUMBER_LENGTHS[spec.purpose ?? 'other']!;
      const minLength = spec.min_length ?? min;
      const maxLength = Math.max(minLength, spec.max_length ?? max);
      return {
        ...base,
        mode: 'sequence',
        purpose: spec.purpose ?? 'other',
        minLength,
        maxLength,
        timeoutSeconds: spec.timeout_seconds ?? CFG.sequenceTimeoutSeconds,
        keys: [],
      };
    }
  }
}

/** Single-key forms collect 1 digit; sequences collect up to maxLength (+#). */
export function stageMode(form: KeypadForm, stage: FormStage): 'single' | 'sequence' {
  return stage === 'date_digits' ? 'sequence' : form.mode;
}

export function stageLengths(form: KeypadForm, stage: FormStage): [number, number] {
  return stage === 'date_digits' ? [4, 4] : [form.minLength, form.maxLength];
}

const reservedSegments = (sequence: boolean): PromptSegment[] => [
  { text: sequence ? FIXED_FRAGMENTS.repeatSequence : FIXED_FRAGMENTS.repeat, fixed: true },
  ...(CFG.announceOptOut ? [{ text: FIXED_FRAGMENTS.optOut, fixed: true }] : []),
  ...(CFG.announceVoice ? [{ text: FIXED_FRAGMENTS.voice, fixed: true }] : []),
];

/** The spoken prompt: question + auto-generated option lines + "dobara sunne ke liye 0". */
export function buildPrompt(form: KeypadForm, stage: FormStage = 'main'): PromptSegment[] {
  if (stage === 'date_digits')
    return [{ text: FIXED_FRAGMENTS.dateDigits, fixed: true }, ...reservedSegments(true)];
  const segments: PromptSegment[] = [{ text: form.question, fixed: false }];
  if (form.type === 'rating') segments.push({ text: FIXED_FRAGMENTS.ratingScale, fixed: true });
  else if (form.mode === 'single')
    for (const key of form.keys) {
      segments.push({
        text: optionLine(key.label),
        fixed: (SEEDED_LABELS as readonly string[]).includes(key.label),
      });
      segments.push({ text: FIXED_FRAGMENTS.press[key.digit]!, fixed: true });
    }
  else if (form.type === 'date') segments.push({ text: FIXED_FRAGMENTS.dateDigits, fixed: true });
  else segments.push({ text: FIXED_FRAGMENTS.sequenceEnd, fixed: true });
  segments.push(...reservedSegments(stageMode(form, stage) === 'sequence'));
  return segments;
}

export const promptText = (segments: PromptSegment[]) => segments.map((s) => s.text).join(' ');

/** Calendar date in IST, offset by whole days. */
function istDate(now: Date, offsetDays = 0): { y: number; m: number; d: number } {
  const ist = new Date(now.getTime() + 330 * 60_000 + offsetDays * 86_400_000);
  return { y: ist.getUTCFullYear(), m: ist.getUTCMonth() + 1, d: ist.getUTCDate() };
}
const iso = ({ y, m, d }: { y: number; m: number; d: number }) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function ddmmToDate(digits: string, now: Date): string | null {
  const d = Number(digits.slice(0, 2));
  const m = Number(digits.slice(2, 4));
  if (m < 1 || m > 12 || d < 1) return null;
  const today = istDate(now);
  let y = today.y;
  if (m < today.m || (m === today.m && d < today.d)) y += 1;
  if (d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return null;
  return iso({ y, m, d });
}

/**
 * Evaluate one completed input. `digits` excludes the finishing '#'.
 * In sequences, 9 / 0 count as reserved only when pressed alone and the form needs 2+ digits (so a pincode
 * containing 0 or 9 still works). '*' anywhere switches to voice.
 */
export function evaluate(form: KeypadForm, stage: FormStage, digits: string, now = new Date()): Evaluation {
  if (digits.includes(RESERVED_KEYS.voice)) return { kind: 'reserved', reserved: 'voice' };
  const mode = stageMode(form, stage);
  const [minLength, maxLength] = stageLengths(form, stage);
  const reservedAlone = mode === 'single' || minLength >= 2;
  if (reservedAlone && digits === RESERVED_KEYS.optOut) return { kind: 'reserved', reserved: 'opt_out' };
  if (reservedAlone && digits === RESERVED_KEYS.repeat) return { kind: 'repeat' };
  if (!/^\d+$/.test(digits)) return { kind: 'invalid' };

  if (mode === 'single') {
    const key = form.keys.find((k) => k.digit === digits);
    if (!key) return { kind: 'invalid' };
    if (form.type === 'date') {
      if (key.value === 'other') return { kind: 'next_stage', stage: 'date_digits' };
      return { kind: 'answered', value: iso(istDate(now, Number(key.value))), label: key.label };
    }
    return { kind: 'answered', value: key.value, label: key.label };
  }

  if (digits.length < minLength || digits.length > maxLength) return { kind: 'invalid' };
  if (form.type === 'date') {
    const date = ddmmToDate(digits, now);
    return date ? { kind: 'answered', value: date, label: date } : { kind: 'invalid' };
  }
  if (form.purpose === 'time') {
    const h = Number(digits.slice(0, 2));
    const m = Number(digits.slice(2, 4));
    if (h > 23 || m > 59) return { kind: 'invalid' };
    const value = `${digits.slice(0, 2)}:${digits.slice(2, 4)}`;
    return { kind: 'answered', value, label: value };
  }
  if (form.purpose === 'quantity' || form.purpose === 'amount') {
    return { kind: 'answered', value: Number(digits), label: digits };
  }
  return { kind: 'answered', value: digits, label: digits };
}

export const segmentHash = (text: string, voice: string, style: string, model: string) =>
  createHash('sha256').update(`ivr-agent\n${model}\n${voice}\n${style}\n${text}`).digest('hex').slice(0, 24);

/** Every fixed fragment (what the seed script pre-generates). */
export function allFixedFragments(): string[] {
  return [
    ...Object.values(FIXED_FRAGMENTS.press),
    FIXED_FRAGMENTS.repeat,
    FIXED_FRAGMENTS.repeatSequence,
    FIXED_FRAGMENTS.optOut,
    FIXED_FRAGMENTS.voice,
    FIXED_FRAGMENTS.invalid,
    FIXED_FRAGMENTS.noInput,
    FIXED_FRAGMENTS.thanks,
    FIXED_FRAGMENTS.sequenceEnd,
    FIXED_FRAGMENTS.dateDigits,
    FIXED_FRAGMENTS.ratingScale,
    ...SEEDED_LABELS.map(optionLine),
  ];
}
