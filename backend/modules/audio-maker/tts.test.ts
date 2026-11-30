import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { chintuLanguages, type ChintuLanguage } from '../../../shared/locales';
import { openRouterModels } from '../../config/ai-models';
import { AUDIO_ROOT, DEFAULT_STYLE, DEFAULT_VOICE } from './config';
import { makeClip } from './service';
import { audioStore } from './store';
import { synthesize, synthesizePhonePcm, synthesizeReceptionPhonePcm } from './tts';
import { encodeWav, parseWav } from './wav';

const samplePrompts = {
  hi: 'नमस्ते, नेहा जी।',
  kn: 'ನಮಸ್ಕಾರ, ನೇಹಾ.',
  ta: 'வணக்கம், நேஹா.',
  te: 'నమస్కారం, నేహా.',
  ml: 'നമസ്കാരം, നേഹ.',
  mr: 'नमस्कार, नेहा.',
  bn: 'নমস্কার, নেহা।',
  gu: 'નમસ્તે, નેહા.',
  pa: 'ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ, ਨੇਹਾ।',
  or: 'ନମସ୍କାର, ନେହା।',
  as: 'নমস্কাৰ, নেহা।',
  ur: 'آداب، نیہا۔',
  en: 'Hello, Neha.',
} satisfies Record<ChintuLanguage, string>;

test('OpenRouter speech preserves native prompt text, writes 8 kHz WAVs, and reuses both clip versions', async () => {
  const businessId = `tts-test-${randomUUID()}`;
  const cacheRoot = path.resolve(AUDIO_ROOT);
  const clipDir = path.resolve(cacheRoot, businessId);
  if (path.dirname(clipDir) !== cacheRoot) throw new Error('Expected a local audio fixture directory.');

  const originalFetch = globalThis.fetch;
  const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
  const previousGeminiKey = process.env.GEMINI_API_KEY;
  const requestInputs: string[] = [];
  const clipText = 'ನಮಸ್ಕಾರ, Neha. Press 1.';
  const cachedText = 'Welcome to the office.';
  const legacyId = createHash('sha256')
    .update(`gemini-3.8-flash-tts\n${DEFAULT_VOICE}\n${DEFAULT_STYLE}\n${cachedText}`)
    .digest('hex')
    .slice(0, 24);
  const cachedWav = encodeWav({ sampleRate: 8_000, samples: new Int16Array(8_000) });

  let malformed = false;
  try {
    delete process.env.OPENROUTER_API_KEY;
    process.env.GEMINI_API_KEY = 'unused-direct-provider-key';
    globalThis.fetch = Object.assign(
      async (resource: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        expect(String(resource)).toBe('https://openrouter.ai/api/v1/audio/speech');
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-speech-key');
        const request = JSON.parse(String(init?.body));
        expect(request).toMatchObject({
          model: openRouterModels.speech.model,
          voice: DEFAULT_VOICE,
          response_format: 'pcm',
          provider: { data_collection: 'deny' },
        });
        expect(request.instructions).toContain('Preserve its language, code-switching, and proper names.');
        if (request.input === clipText) expect(request.instructions).toContain(DEFAULT_STYLE);
        requestInputs.push(request.input);
        return new Response(Buffer.alloc(malformed ? 1 : 48_000), {
          headers: { 'Content-Type': 'audio/pcm' },
        });
      },
      { preconnect: originalFetch.preconnect },
    );
    await audioStore.saveClip(
      businessId,
      {
        id: legacyId,
        label: 'Old greeting',
        text: cachedText,
        voice: DEFAULT_VOICE,
        style: DEFAULT_STYLE,
        durationMs: 1_000,
        bytes: cachedWav.length,
        costUsd: 0.001,
        createdAt: new Date().toISOString(),
      },
      cachedWav,
    );
    expect(await makeClip(businessId, { text: cachedText })).toMatchObject({
      reused: true,
      clip: { id: legacyId, costUsd: 0.001 },
    });
    await expect(makeClip(businessId, { text: clipText })).rejects.toMatchObject({ status: 503 });
    expect(requestInputs).toEqual([]);

    process.env.OPENROUTER_API_KEY = 'fixture-speech-key';
    const made = await makeClip(businessId, { text: clipText });
    expect(made).toMatchObject({
      reused: false,
      clip: { text: clipText, durationMs: 1_000, costUsd: null },
    });
    const savedWav = await audioStore.readWav(businessId, made.clip.id);
    const decoded = parseWav(savedWav!);
    expect(decoded.sampleRate).toBe(8_000);
    expect(decoded.samples).toHaveLength(8_000);
    expect(await makeClip(businessId, { text: clipText })).toMatchObject({
      reused: true,
      clip: { id: made.clip.id },
    });

    for (const language of chintuLanguages)
      await synthesize({ text: samplePrompts[language], voice: DEFAULT_VOICE });
    expect(requestInputs).toEqual([clipText, ...chintuLanguages.map((language) => samplePrompts[language])]);

    malformed = true;
    await expect(synthesize({ text: 'Check malformed bytes', voice: DEFAULT_VOICE })).rejects.toMatchObject({
      code: 'bad_audio',
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
    if (previousGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGeminiKey;
    await rm(clipDir, { recursive: true, force: true });
  }
});

test('shared speech uses injected request settings and cancels PCM streams over 3 MB', async () => {
  const signal = new AbortController().signal;
  const block = new Uint8Array(1_000_000);
  let pulls = 0;
  let canceled = false;
  const tooLarge = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(block);
    },
    cancel() {
      canceled = true;
    },
  });
  const client = {
    async post(path: string, body: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }) {
      expect(path).toBe('audio/speech');
      expect(body).toMatchObject({ input: 'ನಮಸ್ಕಾರ.', voice: 'Charon', response_format: 'pcm' });
      expect(options).toEqual({ signal, timeoutMs: 13_000 });
      return new Response(tooLarge, { headers: { 'Content-Type': 'audio/pcm' } });
    },
  };
  await expect(
    synthesizePhonePcm({ text: 'ನಮಸ್ಕಾರ.', voice: 'Charon', signal }, { client, timeoutMs: 13_000 }),
  ).rejects.toMatchObject({ code: 'invalid_response' });
  expect(canceled).toBe(true);
  expect(pulls).toBeGreaterThanOrEqual(4);
  expect(pulls).toBeLessThanOrEqual(5);
});

test.each([402, 429])('reception speaks the same answer through its backup route after HTTP %s', async (status) => {
  const requests: Record<string, unknown>[] = [];
  const client = {
    async post(_path: string, body: Record<string, unknown>) {
      requests.push(body);
      if (requests.length === 1) return new Response(null, { status });
      return new Response(Buffer.alloc(48_000), { headers: { 'Content-Type': 'audio/pcm;rate=24000;channels=1' } });
    },
  };
  const input = { text: 'ನಮಸ್ಕಾರ.', voice: 'Charon', signal: new AbortController().signal };
  const { samples } = await synthesizeReceptionPhonePcm(input, { client });
  expect(samples).toHaveLength(8_000);
  expect(requests).toEqual([
    expect.objectContaining({ model: openRouterModels.speech.model, input: input.text, voice: input.voice }),
    expect.objectContaining({
      model: openRouterModels.receptionSpeechFallback.model,
      provider: { only: [openRouterModels.receptionSpeechFallback.provider] },
      input: input.text,
      voice: input.voice,
    }),
  ]);
});

test('reception does not synthesize a fallback after caller interruption', async () => {
  const controller = new AbortController();
  let requests = 0;
  const client = {
    async post() {
      requests++;
      controller.abort();
      return new Response(null, { status: 429 });
    },
  };
  await expect(
    synthesizeReceptionPhonePcm({ text: 'Hello.', voice: 'Charon', signal: controller.signal }, { client }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests).toBe(1);
});
