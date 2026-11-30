/**
 * IVR Agent runtime: per-call keypad state, the streamed-call form runner, results and logging hooks.
 *
 * Streamed calls (Plivo audio stream, production default): the voice agent's `ask_keypad` tool call pauses the AI
 * turn, `askOnStream` plays the prompt over the stream, collects `dtmf` frames pushed in by reception-live,
 * validates, re-prompts, and resolves a structured KeypadResult that goes back to the agent as the tool result.
 *
 * Coordination: `isKeypadActive(callId)` / `onKeypadActivity(listener)` let other agents (Silence Killer) stay quiet
 * while a keypad prompt is playing or waiting for digits. The IVR Agent only collects input; it never acts.
 */
import { randomUUID } from 'node:crypto';
import { FIXED_FRAGMENTS, IVR_AGENT_CONFIG as CFG, RESERVED_KEYS } from './config';
import {
  buildPrompt,
  evaluate,
  parseKeypadForm,
  promptText,
  stageLengths,
  stageMode,
  type FormStage,
  type KeypadForm,
  type KeypadResult,
  type PromptSegment,
} from './forms';

// ── activity registry (coordination hook) ────────────────────────────────────

export interface KeypadActivity {
  callId: string;
  formId: string;
  active: boolean;
  phase: 'prompting' | 'waiting' | 'done';
}
const activeForms = new Map<string, string>();
const listeners = new Set<(event: KeypadActivity) => void>();

/** True while a keypad prompt is playing or waiting for digits on this call. Silence Killer: no fillers then. */
export function isKeypadActive(callId: string): boolean {
  return activeForms.has(callId.toLowerCase());
}

export function onKeypadActivity(listener: (event: KeypadActivity) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(event: KeypadActivity) {
  if (event.active) activeForms.set(event.callId, event.formId);
  else if (activeForms.get(event.callId) === event.formId) activeForms.delete(event.callId);
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A listener must never break the call.
    }
  }
}

// ── results (debug read via MCP get_ivr_form_result) + logging sink ──────────

export interface StoredKeypadResult extends KeypadResult {
  businessId: string | null;
  path: 'stream' | 'xml' | 'simulation';
  finishedAt: string;
}
const results = new Map<string, StoredKeypadResult>();
type ResultSink = (result: StoredKeypadResult) => void;
let sink: ResultSink | undefined;

/** backend/index.ts wires this to the IvrFormLog table. */
export function setKeypadResultSink(next: ResultSink | undefined) {
  sink = next;
}

export function recordKeypadResult(
  result: KeypadResult,
  meta: { businessId: string | null; path: StoredKeypadResult['path'] },
): StoredKeypadResult {
  const stored = { ...result, ...meta, finishedAt: new Date().toISOString() };
  const cutoff = Date.now() - CFG.resultTtlMs;
  for (const [id, item] of results)
    if (Date.parse(item.finishedAt) < cutoff || results.size >= CFG.maxStoredResults) results.delete(id);
    else break;
  results.set(result.formId, stored);
  console.info(
    '[chintu:ivr-agent]',
    JSON.stringify({
      formId: result.formId,
      callUuid: result.callId,
      type: result.type,
      status: result.status,
      reserved: result.reserved,
      attempts: result.attempts,
      durationMs: result.durationMs,
      path: meta.path,
    }),
  );
  try {
    sink?.(stored);
  } catch {
    // Logging is best effort.
  }
  return stored;
}

export function getKeypadResult(formId: string): StoredKeypadResult | null {
  return results.get(formId) ?? null;
}

export function listKeypadResults(filter: { businessId?: string | null; callId?: string } = {}) {
  return [...results.values()]
    .filter((r) => (filter.businessId === undefined || r.businessId === filter.businessId) && (!filter.callId || r.callId === filter.callId))
    .reverse();
}

// ── streamed-call runner ─────────────────────────────────────────────────────

export interface StreamKeypadIo {
  /** Play prompt segments (already ordered). Resolves once queued; returns the audio length in ms. */
  play(segments: PromptSegment[], signal: AbortSignal): Promise<number>;
  /** Stop prompt audio (digit barge-in). */
  stop(): void;
  /** Optional trace hook (simulation prints prompts). */
  trace?(event: { type: 'prompt' | 'digit' | 'result'; text?: string; digit?: string }): void;
}

export interface StreamKeypad {
  /** Run one form to completion. Rejects only on invalid spec; call end resolves `no_input` / `cancelled`. */
  ask(spec: unknown, signal?: AbortSignal): Promise<KeypadResult>;
  /** Feed one Plivo `dtmf` digit. Returns true when a keypad form consumed it. */
  pushDigit(digit: string): boolean;
  active(): boolean;
  close(): void;
}

/**
 * One per streamed call. Forms run one at a time.
 * `timeScale` lets simulations shrink real timeouts (1 = real time).
 */
export function createStreamKeypad({
  callId,
  businessId = null,
  io,
  path = 'stream',
  timeScale = 1,
}: {
  callId: string;
  businessId?: string | null;
  io: StreamKeypadIo;
  path?: StoredKeypadResult['path'];
  timeScale?: number;
}): StreamKeypad {
  const call = callId.toLowerCase();
  let current: ((digit: string) => void) | undefined;
  let closed = false;
  const closers = new Set<() => void>();

  async function ask(spec: unknown, outer?: AbortSignal): Promise<KeypadResult> {
    const form: KeypadForm = parseKeypadForm(spec);
    if (current) throw new Error('A keypad form is already running on this call');
    const formId = randomUUID();
    const startedAt = Date.now();
    let stage: FormStage = 'main';
    let attempts = 0;
    let freeRepeats = 0;
    let digits = '';
    let lastDigits = '';
    const control = new AbortController();
    const signal = outer ? AbortSignal.any([outer, control.signal]) : control.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gapTimer: ReturnType<typeof setTimeout> | undefined;
    let ready = false;
    let wake: ((reason: 'digits' | 'timeout') => void) | undefined;

    const finish = (partial: Pick<KeypadResult, 'status' | 'value' | 'label'> & Partial<KeypadResult>) => {
      const result: KeypadResult = {
        formId,
        callId: call,
        type: form.type,
        question: form.question,
        digits: lastDigits,
        attempts: Math.max(1, attempts),
        durationMs: Date.now() - startedAt,
        ...partial,
      };
      io.trace?.({ type: 'result', text: JSON.stringify(result) });
      return result;
    };

    const say = async (segments: PromptSegment[]) => {
      io.trace?.({ type: 'prompt', text: promptText(segments) });
      return io.play(segments, signal);
    };

    const waitForInput = (seconds: number) =>
      new Promise<'digits' | 'timeout'>((resolve) => {
        clearTimeout(timer);
        wake = resolve;
        timer = setTimeout(() => resolve('timeout'), seconds * 1_000 * timeScale);
      });

    current = (digit: string) => {
      io.trace?.({ type: 'digit', digit });
      io.stop();
      if (ready) return;
      const done = () => {
        clearTimeout(gapTimer);
        ready = true;
        wake?.('digits');
      };
      if (stageMode(form, stage) === 'single') {
        digits = digit;
        return done();
      }
      if (digit === '#') return done();
      digits += digit;
      const [, max] = stageLengths(form, stage);
      if (digit === RESERVED_KEYS.voice || digits.length >= max) return done();
      // Restart the inter-digit timer.
      clearTimeout(gapTimer);
      gapTimer = setTimeout(done, CFG.interDigitTimeoutSeconds * 1_000 * timeScale);
    };

    const close = () => control.abort();
    closers.add(close);
    emit({ callId: call, formId, active: true, phase: 'prompting' });
    try {
      let prefix: PromptSegment[] = [];
      for (;;) {
        if (signal.aborted || closed) return finish({ status: 'no_input', value: null, label: null, reason: 'cancelled' });
        digits = '';
        ready = false;
        clearTimeout(gapTimer);
        let playedMs = 0;
        try {
          playedMs = await say([...prefix, ...buildPrompt(form, stage)]);
        } catch {
          if (signal.aborted) return finish({ status: 'no_input', value: null, label: null, reason: 'cancelled' });
          return finish({ status: 'no_input', value: null, label: null, reason: 'audio_unavailable' });
        }
        prefix = [];
        emit({ callId: call, formId, active: true, phase: 'waiting' });
        // Digits pressed during the prompt (barge-in) are already in `digits`.
        const outcome = ready ? 'digits' : await waitForInput(playedMs / 1_000 + form.timeoutSeconds);
        clearTimeout(timer);
        clearTimeout(gapTimer);
        ready = true;
        wake = undefined;
        if (signal.aborted) return finish({ status: 'no_input', value: null, label: null, reason: 'cancelled' });
        if (outcome === 'timeout' && !digits) {
          attempts++;
          if (attempts > form.retries) return finish({ status: 'no_input', value: null, label: null, reason: 'timeout' });
          prefix = [{ text: FIXED_FRAGMENTS.noInput, fixed: true }];
          continue;
        }
        lastDigits = digits;
        const result = evaluate(form, stage, digits);
        if (result.kind === 'repeat') {
          if (++freeRepeats > CFG.maxFreeRepeats) attempts++;
          if (attempts > form.retries) return finish({ status: 'no_input', value: null, label: null, reason: 'invalid' });
          continue;
        }
        attempts++;
        if (result.kind === 'reserved')
          return finish({ status: 'reserved', reserved: result.reserved, value: null, label: null });
        if (result.kind === 'next_stage') {
          stage = result.stage;
          attempts = 0;
          continue;
        }
        if (result.kind === 'invalid') {
          if (attempts > form.retries) return finish({ status: 'no_input', value: null, label: null, reason: 'invalid' });
          prefix = [{ text: FIXED_FRAGMENTS.invalid, fixed: true }];
          continue;
        }
        if (CFG.thankOnAnswer) await say([{ text: FIXED_FRAGMENTS.thanks, fixed: true }]).catch(() => 0);
        return finish({ status: 'answered', value: result.value, label: result.label });
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(gapTimer);
      current = undefined;
      closers.delete(close);
      emit({ callId: call, formId, active: false, phase: 'done' });
    }
  }

  return {
    async ask(spec, signal) {
      const result = await ask(spec, signal);
      recordKeypadResult(result, { businessId, path });
      return result;
    },
    pushDigit(digit) {
      if (!current || !/^[0-9*#]$/.test(digit)) return false;
      current(digit);
      return true;
    },
    active: () => Boolean(current),
    close() {
      closed = true;
      for (const close of closers) close();
    },
  };
}

// ── call → keypad binding for the ai tool registry ───────────────────────────

const bindings = new Map<string, StreamKeypad>();

/** reception-live binds its keypad so the generic `ask_keypad` ai tool can reach the live call. */
export function bindCallKeypad(callId: string, keypad: StreamKeypad): () => void {
  const key = callId.toLowerCase();
  bindings.set(key, keypad);
  return () => {
    if (bindings.get(key) === keypad) bindings.delete(key);
  };
}

export function keypadForCall(callId: string): StreamKeypad | undefined {
  return bindings.get(callId.toLowerCase());
}
