/**
 * audio-maker: pre-created call audio through OpenRouter and the business's IVR menu.
 * - Clips are content-addressed (text + voice + style + model), so the same prompt is generated once and reused.
 * - The audio-maker agent writes prompt scripts from a brief, creates the clips and saves
 *   an IVR *draft*. Only an explicit activation (owner, REST or MCP commit) makes a menu live on calls.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chintuLanguages, chintuLocales } from '../../../shared/locales';
import type { PrismaClient } from '../../generated/prisma/client';
import { createAiEngine, ProviderError, type AiRunResult, type ToolDefinition } from '../ai';
import { isUncertainAiHttpStatus, recordAiSupplierCost } from '../ai-credits/metering';
import { resolveMcpConfig } from '../mcp/config';
import {
  DEFAULT_STYLE,
  DEFAULT_VOICE,
  MAX_CLIP_CHARS,
  MAX_CLIPS_PER_BUSINESS,
  TTS_MODEL,
  VOICES,
} from './config';
import { audioStore, type ClipRecord, type IvrMenu, type IvrState } from './store';
import { synthesize, TtsError, ttsConfigured } from './tts';

export class AudioMakerError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly uncertain = false,
  ) {
    super(message);
    this.name = 'AudioMakerError';
  }
}

export interface ClipView extends ClipRecord {
  url: string;
}

export interface MakeClipInput {
  text: string;
  label?: string;
  voice?: string;
  style?: string;
}

export const MAX_AUDIO_JOB_CLIPS = 13;

const clipWrites = new Map<string, Promise<unknown>>();

async function serializeClipWrite<T>(businessId: string, work: () => Promise<T>): Promise<T> {
  const result = (clipWrites.get(businessId) ?? Promise.resolve()).catch(() => undefined).then(work);
  clipWrites.set(businessId, result);
  try {
    return await result;
  } finally {
    if (clipWrites.get(businessId) === result) clipWrites.delete(businessId);
  }
}

export interface IvrMenuInput {
  greetingClipId: string;
  options: Array<{ digit: string; label: string; clipId: string }>;
  fallbackClipId?: string | null;
  goodbyeClipId?: string | null;
}

const DIGITS = /^[0-9*#]$/;
const LEGACY_CLIP_MODEL = 'gemini-3.8-flash-tts';

/** Public URL the telephony provider fetches. Clip ids are content hashes, so URLs are not guessable. */
export function clipUrl(businessId: string, clipId: string): string {
  return `${resolveMcpConfig().baseUrl}/api/audio/${businessId}/${clipId}.wav`;
}

const view = (businessId: string, clip: ClipRecord): ClipView => ({
  ...clip,
  url: clipUrl(businessId, clip.id),
});

function clipSpec(input: MakeClipInput) {
  const text = input.text?.trim();
  if (!text) throw new AudioMakerError(400, 'Text is required.');
  if (text.length > MAX_CLIP_CHARS)
    throw new AudioMakerError(400, `Text is longer than ${MAX_CLIP_CHARS} characters.`);
  const voice = input.voice?.trim() || DEFAULT_VOICE;
  if (!VOICES[voice])
    throw new AudioMakerError(400, `Unknown voice. Use one of: ${Object.keys(VOICES).join(', ')}.`);
  const style = input.style?.trim() || DEFAULT_STYLE;

  const clipId = (model: string) =>
    createHash('sha256').update(`${model}\n${voice}\n${style}\n${text}`).digest('hex').slice(0, 24);
  return { id: clipId(TTS_MODEL), legacyId: clipId(LEGACY_CLIP_MODEL), text, voice, style };
}

async function readReusableClip(businessId: string, { id, legacyId }: ReturnType<typeof clipSpec>) {
  const clips = await audioStore.listClips(businessId);
  for (const candidateId of [id, legacyId]) {
    const existing = clips.find((clip) => clip.id === candidateId);
    if (existing && (await audioStore.readWav(businessId, candidateId))) return view(businessId, existing);
  }
  return null;
}

export function findReusableClip(businessId: string, input: MakeClipInput) {
  return readReusableClip(businessId, clipSpec(input));
}

export function makeClip(businessId: string, input: MakeClipInput) {
  return serializeClipWrite(businessId, async (): Promise<{ clip: ClipView; reused: boolean }> => {
    const spec = clipSpec(input);
    const { id, text, voice, style } = spec;
    const existing = await readReusableClip(businessId, spec);
    if (existing) return { clip: existing, reused: true };

    const clips = await audioStore.listClips(businessId);
    if (clips.length >= MAX_CLIPS_PER_BUSINESS)
      throw new AudioMakerError(409, 'Clip limit reached. Delete unused clips first.');
    if (!ttsConfigured()) throw new AudioMakerError(503, 'Speech generation is not configured (OPENROUTER_API_KEY).');

    let result;
    const evidence = {
      attemptKey: randomUUID(),
      provider: 'openrouter',
      payer: 'd10' as const,
      source: 'openrouter_audio_speech',
      model: TTS_MODEL,
    };
    try {
      result = await synthesize({ text, voice, style });
    } catch (err) {
      await recordAiSupplierCost({ ...evidence, status: 'unknown' });
      if (err instanceof TtsError)
        throw new AudioMakerError(
          502,
          err.message,
          ['transport_error', 'timeout', 'invalid_response'].includes(err.code) ||
            isUncertainAiHttpStatus(err.status),
        );
      throw err;
    }
    await recordAiSupplierCost({
      ...evidence,
      status: 'unknown',
      units: result.durationMs,
    });
    const record: ClipRecord = {
      id,
      label: input.label?.trim().slice(0, 80) || text.slice(0, 60),
      text,
      voice,
      style,
      durationMs: result.durationMs,
      bytes: result.wav.length,
      costUsd: null,
      createdAt: new Date().toISOString(),
    };
    await audioStore.saveClip(businessId, record, result.wav);
    return { clip: view(businessId, record), reused: false };
  });
}

export async function listClips(businessId: string): Promise<ClipView[]> {
  return (await audioStore.listClips(businessId)).map((c) => view(businessId, c));
}

export async function deleteClip(businessId: string, clipId: string): Promise<void> {
  return serializeClipWrite(businessId, async () => {
    const { live } = await audioStore.getIvr(businessId);
    if (live && menuClipIds(live).includes(clipId))
      throw new AudioMakerError(409, 'That clip is used by the live IVR menu.');
    if (!(await audioStore.deleteClip(businessId, clipId))) throw new AudioMakerError(404, 'Clip not found.');
  });
}

function menuClipIds(menu: IvrMenu): string[] {
  return [
    menu.greetingClipId,
    ...menu.options.map((o) => o.clipId),
    menu.fallbackClipId,
    menu.goodbyeClipId,
  ].filter((id): id is string => Boolean(id));
}

/** Validates a menu against the business's clips and returns it normalized. */
export async function validateMenu(businessId: string, input: IvrMenuInput): Promise<IvrMenu> {
  const known = new Set((await audioStore.listClips(businessId)).map((c) => c.id));
  const menu: IvrMenu = {
    greetingClipId: input.greetingClipId,
    options: (input.options ?? []).map((o) => ({
      digit: String(o.digit),
      label: String(o.label ?? '').slice(0, 80),
      clipId: o.clipId,
    })),
    fallbackClipId: input.fallbackClipId ?? null,
    goodbyeClipId: input.goodbyeClipId ?? null,
    updatedAt: new Date().toISOString(),
  };
  if (menu.options.length > 10) throw new AudioMakerError(400, 'At most 10 IVR options.');
  const digits = new Set<string>();
  for (const o of menu.options) {
    if (!DIGITS.test(o.digit)) throw new AudioMakerError(400, `Invalid IVR digit "${o.digit}".`);
    if (digits.has(o.digit)) throw new AudioMakerError(400, `Digit ${o.digit} is used twice.`);
    digits.add(o.digit);
  }
  for (const id of menuClipIds(menu))
    if (!known.has(id)) throw new AudioMakerError(400, `Unknown clip id ${id}. Create the clip first.`);
  return menu;
}

export async function getIvr(businessId: string): Promise<IvrState> {
  return audioStore.getIvr(businessId);
}

export async function saveIvrDraft(businessId: string, input: IvrMenuInput): Promise<IvrMenu> {
  const menu = await validateMenu(businessId, input);
  const state = await audioStore.getIvr(businessId);
  await audioStore.saveIvr(businessId, { ...state, draft: menu });
  return menu;
}

/** Make a menu live on calls: the given one, or the saved draft. */
export async function activateIvr(businessId: string, input?: IvrMenuInput): Promise<IvrMenu> {
  const state = await audioStore.getIvr(businessId);
  const source = input ?? state.draft;
  if (!source) throw new AudioMakerError(400, 'No IVR menu given and no draft saved.');
  const menu = await validateMenu(businessId, source);
  await audioStore.saveIvr(businessId, { live: menu, draft: input ? state.draft : null });
  return menu;
}

export async function disableIvr(businessId: string): Promise<void> {
  const state = await audioStore.getIvr(businessId);
  await audioStore.saveIvr(businessId, { ...state, live: null });
}

/** What the calling module needs to answer a call: live menu with playable URLs, or null. */
export async function liveIvrForCall(businessId: string): Promise<{
  greetingUrl: string;
  options: Array<{ digit: string; label: string; url: string }>;
  fallbackUrl: string | null;
  goodbyeUrl: string | null;
} | null> {
  const { live } = await audioStore.getIvr(businessId).catch(() => ({ live: null }) as IvrState);
  if (!live) return null;
  return {
    greetingUrl: clipUrl(businessId, live.greetingClipId),
    options: live.options.map((o) => ({
      digit: o.digit,
      label: o.label,
      url: clipUrl(businessId, o.clipId),
    })),
    fallbackUrl: live.fallbackClipId ? clipUrl(businessId, live.fallbackClipId) : null,
    goodbyeUrl: live.goodbyeClipId ? clipUrl(businessId, live.goodbyeClipId) : null,
  };
}

// ── the audio-maker agent ───────────────────────────────────────────────────

const stringProp = (description: string) => ({ type: 'string', description });

function agentTools(
  maxClips: number,
  onGenerated: (id: string) => void,
  onUncertain: (error: AudioMakerError) => void,
): ToolDefinition<any>[] {
  let attempts = 0;
  return [
    {
      name: 'make_call_audio',
      description:
        'Generate or reuse one prerecorded phone prompt and return its clip ID, duration, and URL.',
      parameters: {
        type: 'object',
        properties: {
          text: stringProp('Exactly what the caller hears. Short, natural phone sentences.'),
          label: stringProp('Short name, e.g. "Greeting" or "Option 1 – bookings".'),
          voice: {
            type: 'string',
            enum: Object.keys(VOICES),
            description: `Voice; default ${DEFAULT_VOICE}.`,
          },
          style: stringProp('Delivery direction, e.g. "warm, friendly receptionist".'),
        },
        required: ['text', 'label'],
        additionalProperties: false,
      },
      async handler(ctx, args) {
        if (!ctx.businessId) throw new Error('No business');
        const saved = await findReusableClip(ctx.businessId, args);
        if (saved)
          return { clipId: saved.id, label: saved.label, durationMs: saved.durationMs, reused: true };
        if (attempts >= maxClips) throw new Error('The request reached the approved limit for new clips.');
        attempts += 1;
        try {
          const { clip, reused } = await makeClip(ctx.businessId, args);
          if (!reused) onGenerated(clip.id);
          return { clipId: clip.id, label: clip.label, durationMs: clip.durationMs, reused };
        } catch (error) {
          if (error instanceof AudioMakerError && error.uncertain) onUncertain(error);
          throw error;
        }
      },
    },
    {
      name: 'list_call_audio',
      description: "List the business's existing call audio clips (id, label, text).",
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async handler(ctx) {
        if (!ctx.businessId) throw new Error('No business');
        return (await audioStore.listClips(ctx.businessId)).map((c) => ({
          clipId: c.id,
          label: c.label,
          text: c.text,
        }));
      },
    },
    {
      name: 'save_ivr_draft',
      description:
        'Save an IVR menu draft from existing clip ids: a greeting, digit options, optional fallback and goodbye. A person activates it later.',
      parameters: {
        type: 'object',
        properties: {
          greetingClipId: stringProp('Clip played when the call is answered; it should list the options.'),
          options: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                digit: stringProp('One key: 0-9, * or #.'),
                label: stringProp('What this option is for.'),
                clipId: stringProp('Clip played after the caller presses this key.'),
              },
              required: ['digit', 'label', 'clipId'],
              additionalProperties: false,
            },
          },
          fallbackClipId: stringProp('Clip for no input or an invalid key.'),
          goodbyeClipId: stringProp('Clip played before hanging up.'),
        },
        required: ['greetingClipId', 'options'],
        additionalProperties: false,
      },
      async handler(ctx, args) {
        if (!ctx.businessId) throw new Error('No business');
        const draft = await saveIvrDraft(ctx.businessId, args);
        return { saved: true, options: draft.options.length };
      },
    },
  ];
}

async function agentSystemPrompt(prisma: PrismaClient, businessId: string): Promise<string> {
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { name: true, industry: true, phone: true },
  });
  return buildAudioMakerPrompt(business);
}

/** Pure prompt builder (also shown on the dev /agents page). */
export function buildAudioMakerPrompt(business: { name: string; industry: string | null } | null): string {
  return [
    `You are audio-maker, the voice-prompt producer for ${business?.name ?? 'this business'}${
      business?.industry ? ` (${business.industry})` : ''
    }.`,
    'Every line a caller hears is pre-recorded audio you create with make_call_audio. Keep each prompt short,',
    'clear and natural for a phone line (one idea per clip, under ~20 seconds). For an IVR, create a greeting that',
    'names the business and reads every option ("For bookings, press 1…"), one clip per option, a fallback',
    '("Sorry, I did not get that…") and a goodbye, then call save_ivr_draft with those clip ids.',
    `Supported prompt locales: ${chintuLanguages.map((code) => chintuLocales[code].locale).join(', ')}.`,
    'Write in the requested language and script, or follow the brief’s language when clear.',
    'When neither is clear, use simple Hinglish. Preserve proper names and code-switching.',
    'Use only prices, timings, and phone numbers supplied by the brief or business. Reuse suitable existing clips.',
    'The phone line can only play clips: after an option clip plays, the goodbye plays and the call ends. Calls are',
    'never connected, transferred or put on hold, so never say "connecting you", "please hold" or "transferring";',
    'give the information or the next step (e.g. a WhatsApp number or website) instead, if the brief provides one.',
    'Finish with a short summary of what you created.',
  ].join(' ');
}

/** Agent-internal tools (name + description only), for the dev /agents page. */
export function describeAudioMakerAgentTools() {
  return agentTools(1, () => {}, () => {}).map(({ name, description }) => ({ name, description }));
}

export async function runAudioMakerAgent(
  prisma: PrismaClient,
  input: {
    userId: string;
    businessId: string;
    brief: string;
    channel?: string;
    maxClips?: number;
    onGenerated?: (id: string) => void;
  },
): Promise<AiRunResult> {
  const maxClips = input.maxClips ?? MAX_AUDIO_JOB_CLIPS;
  let generated = 0;
  let uncertain: AudioMakerError | undefined;
  const tools = agentTools(
    maxClips,
    (id) => {
      generated += 1;
      input.onGenerated?.(id);
    },
    (err) => {
      uncertain = err;
    },
  );
  const engine = createAiEngine({ prisma, tools, maxSteps: 16 });
  const result = await engine
    .run({
      userId: input.userId,
      businessId: input.businessId,
      channel: input.channel ?? 'audio-maker',
      system: `${await agentSystemPrompt(prisma, input.businessId)} This request allows up to ${maxClips} new clips.`,
      messages: [{ role: 'user', content: input.brief }],
    })
    .catch((error: unknown) => {
      if (!generated || !(error instanceof ProviderError)) throw error;
      return {
        content: `${generated} new audio clips are ready. Check whether the IVR draft was saved.`,
        status: 'step_limit' as const,
        toolCalls: [],
        steps: 0,
        usage: { model: engine.model.model, inputTokens: 0, outputTokens: 0 },
      };
    });
  if (uncertain && !generated) throw uncertain;
  return result;
}
