/**
 * XML/IVR path: keypad forms as Plivo <GetDigits> + <Play> XML, built on the fly.
 *
 *   openXmlKeypadForm({ callId, form, continueUrl }) → { formId, token, startUrl, xml }
 *     `xml` is the first prompt; a call flow can also <Redirect> to `startUrl`.
 *   POST /api/ivr-agent/xml/:token/digits  (GetDigits action; also the no-input <Redirect>)
 *     → next prompt, or <Play>dhanyavaad</Play><Redirect>{continueUrl}?ivr_form=..&ivr_status=..</Redirect>.
 *
 * The token is `<formId>.<HMAC>` signed with an existing server secret, so a caller cannot forge or replay
 * another form. Form state is in memory (one backend process answers Plivo); finished results go through
 * recordKeypadResult → IvrFormLog and the `get_ivr_form_result` MCP tool.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { KeypadAudio } from './audio';
import { FIXED_FRAGMENTS, IVR_AGENT_CONFIG as CFG } from './config';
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
import { recordKeypadResult } from './runtime';

interface XmlFormState {
  formId: string;
  callId: string;
  businessId: string | null;
  form: KeypadForm;
  stage: FormStage;
  attempts: number;
  freeRepeats: number;
  startedAt: number;
  continueUrl: string | null;
  done: boolean;
  onResult?: (result: KeypadResult) => void;
}

const forms = new Map<string, XmlFormState>();
const fallbackKey = randomBytes(32);
const signingKey = () =>
  process.env.PLIVO_AUTH_TOKEN?.trim() || process.env.JWT_SECRET?.trim() || fallbackKey.toString('hex');

const mac = (formId: string) =>
  createHmac('sha256', signingKey()).update(`chintu-ivr-agent-form\n${formId}`).digest().subarray(0, 18);

export function signFormToken(formId: string) {
  return `${formId}.${mac(formId).toString('base64url')}`;
}

export function verifyFormToken(token: string): string | null {
  const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{24})$/.exec(token);
  if (!match) return null;
  const given = Buffer.from(match[2]!, 'base64url');
  const expected = mac(match[1]!);
  return given.length === expected.length && timingSafeEqual(given, expected) ? match[1]! : null;
}

export const xmlEscape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const xmlDocument = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;

function sweep() {
  const cutoff = Date.now() - CFG.formTtlMs;
  for (const [id, state] of forms) if (state.startedAt < cutoff || forms.size > CFG.maxOpenForms) forms.delete(id);
}

async function plays(audio: KeypadAudio, segments: PromptSegment[]) {
  const urls = await Promise.all(segments.map((segment) => audio.url(segment)));
  return urls.map((url) => `<Play>${xmlEscape(url)}</Play>`).join('');
}

async function promptXml(
  state: XmlFormState,
  audio: KeypadAudio,
  publicBaseUrl: string,
  prefix: PromptSegment[] = [],
) {
  const action = `${publicBaseUrl}/api/ivr-agent/xml/${signFormToken(state.formId)}/digits`;
  const single = stageMode(state.form, state.stage) === 'single';
  const [, max] = stageLengths(state.form, state.stage);
  const segments = [...prefix, ...buildPrompt(state.form, state.stage)];
  const attrs = [
    `action="${xmlEscape(action)}"`,
    'method="POST"',
    'redirect="true"',
    'retries="1"',
    `timeout="${state.form.timeoutSeconds}"`,
    `digitTimeout="${CFG.interDigitTimeoutSeconds}"`,
    `numDigits="${single ? 1 : max + 1}"`,
    ...(single ? [] : ['finishOnKey="#"']),
    `validDigits="${single ? '0123456789*' : '0123456789*#'}"`,
  ].join(' ');
  return {
    text: promptText(segments),
    xml: `<GetDigits ${attrs}>${await plays(audio, segments)}</GetDigits><Redirect method="POST">${xmlEscape(`${action}?timeout=1`)}</Redirect>`,
  };
}

function finishXml(state: XmlFormState, partial: Pick<KeypadResult, 'status' | 'value' | 'label'> & Partial<KeypadResult>, digits: string) {
  state.done = true;
  const result: KeypadResult = {
    formId: state.formId,
    callId: state.callId,
    type: state.form.type,
    question: state.form.question,
    digits,
    attempts: Math.max(1, state.attempts),
    durationMs: Date.now() - state.startedAt,
    ...partial,
  };
  recordKeypadResult(result, { businessId: state.businessId, path: 'xml' });
  try {
    state.onResult?.(result);
  } catch {
    // The caller's hook must not break Plivo's response.
  }
  return result;
}

function continueXml(state: XmlFormState, result: KeypadResult, thanks: string) {
  if (!state.continueUrl) return `${thanks}<Hangup/>`;
  const url = new URL(state.continueUrl);
  url.searchParams.set('ivr_form', state.formId);
  url.searchParams.set('ivr_status', result.status);
  if (result.reserved) url.searchParams.set('ivr_reserved', result.reserved);
  return `${thanks}<Redirect method="POST">${xmlEscape(url.toString())}</Redirect>`;
}

export interface OpenXmlFormInput {
  callId: string;
  businessId?: string | null;
  form: unknown;
  /** Where the call continues after the form (answered / no_input / reserved); query gets ivr_form + ivr_status. */
  continueUrl?: string | null;
  onResult?: (result: KeypadResult) => void;
}

export function createXmlKeypad({ audio, publicBaseUrl }: { audio: KeypadAudio; publicBaseUrl: string }) {
  async function open(input: OpenXmlFormInput) {
    sweep();
    const formId = randomUUID();
    const state: XmlFormState = {
      formId,
      callId: input.callId.toLowerCase(),
      businessId: input.businessId ?? null,
      form: parseKeypadForm(input.form),
      stage: 'main',
      attempts: 0,
      freeRepeats: 0,
      startedAt: Date.now(),
      continueUrl: input.continueUrl ?? null,
      done: false,
      onResult: input.onResult,
    };
    if (state.continueUrl && !URL.canParse(state.continueUrl)) throw new Error('continueUrl must be an absolute URL');
    forms.set(formId, state);
    const prompt = await promptXml(state, audio, publicBaseUrl);
    const token = signFormToken(formId);
    return {
      formId,
      token,
      startUrl: `${publicBaseUrl}/api/ivr-agent/xml/${token}/start`,
      promptText: prompt.text,
      xml: xmlDocument(prompt.xml),
    };
  }

  /** Re-serve the current prompt (for a <Redirect> into the form). */
  async function start(token: string): Promise<string> {
    const formId = verifyFormToken(token);
    const state = formId ? forms.get(formId) : undefined;
    if (!state || state.done) return xmlDocument('<Hangup/>');
    return xmlDocument((await promptXml(state, audio, publicBaseUrl)).xml);
  }

  /** GetDigits action (also the no-input <Redirect>, which posts no Digits). */
  async function digits(token: string, rawDigits: string): Promise<{ xml: string; result?: KeypadResult; promptText?: string }> {
    const formId = verifyFormToken(token);
    const state = formId ? forms.get(formId) : undefined;
    if (!state || state.done) return { xml: xmlDocument('<Hangup/>') };
    const input = rawDigits.replace(/#$/, '').slice(0, CFG.maxNumberLength + 1);
    const thanks = CFG.thankOnAnswer ? await plays(audio, [{ text: FIXED_FRAGMENTS.thanks, fixed: true }]) : '';
    const reprompt = async (prefix: PromptSegment[]) => {
      const prompt = await promptXml(state, audio, publicBaseUrl, prefix);
      return { xml: xmlDocument(prompt.xml), promptText: prompt.text };
    };

    // The no-input <Redirect> carries no digits; a partial sequence (digitTimeout) is still evaluated.
    if (!input) {
      state.attempts++;
      if (state.attempts > state.form.retries) {
        const result = finishXml(state, { status: 'no_input', value: null, label: null, reason: 'timeout' }, '');
        return { xml: xmlDocument(continueXml(state, result, '')), result };
      }
      return reprompt([{ text: FIXED_FRAGMENTS.noInput, fixed: true }]);
    }
    const outcome = evaluate(state.form, state.stage, input);
    if (outcome.kind === 'repeat') {
      if (++state.freeRepeats > CFG.maxFreeRepeats) state.attempts++;
      if (state.attempts > state.form.retries) {
        const result = finishXml(state, { status: 'no_input', value: null, label: null, reason: 'invalid' }, input);
        return { xml: xmlDocument(continueXml(state, result, '')), result };
      }
      return reprompt([]);
    }
    state.attempts++;
    if (outcome.kind === 'reserved') {
      const result = finishXml(state, { status: 'reserved', reserved: outcome.reserved, value: null, label: null }, input);
      return { xml: xmlDocument(continueXml(state, result, '')), result };
    }
    if (outcome.kind === 'next_stage') {
      state.stage = outcome.stage;
      state.attempts = 0;
      return reprompt([]);
    }
    if (outcome.kind === 'invalid') {
      if (state.attempts > state.form.retries) {
        const result = finishXml(state, { status: 'no_input', value: null, label: null, reason: 'invalid' }, input);
        return { xml: xmlDocument(continueXml(state, result, '')), result };
      }
      return reprompt([{ text: FIXED_FRAGMENTS.invalid, fixed: true }]);
    }
    const result = finishXml(state, { status: 'answered', value: outcome.value, label: outcome.label }, input);
    return { xml: xmlDocument(continueXml(state, result, thanks)), result };
  }

  return { open, start, digits };
}

export type XmlKeypad = ReturnType<typeof createXmlKeypad>;
