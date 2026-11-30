import { LiveServerMessage, Modality, type LiveConnectParameters } from '@google/genai';
import { describe, expect, spyOn, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { openRouterModels } from '../../config/ai-models';
import { receptionCopy } from '../../config/reception-copy';
import { createOpenRouterClient } from '../ai/openrouter-client';
import { parseWav } from '../audio-maker/wav';
import { createReceptionConversation } from './reception-conversation';
import { openReceptionIntake } from './reception-intake';
import { callerAudioToPcm, createAssistantAudioEncoder, phonePcmToMuLaw } from './reception-live-audio';
import { createReceptionLive, receptionReplyXml } from './reception-live';
import { createReceptionProfileStore } from './reception-profile';
import { createReceptionUtteranceDetector } from './reception-utterance';

const publicBaseUrl = 'https://example.test';
const env = {
  CHINTU_LIVE_ENABLED: 'true',
  GEMINI_API_KEY: 'test-key-never-used',
  PLIVO_AUTH_ID: 'test-account',
  PLIVO_AUTH_TOKEN: 'test-secret',
};

async function waitFor<T>(read: () => T, expected: T) {
  const deadline = Date.now() + 2_000;
  while (read() !== expected && Date.now() < deadline) await Bun.sleep(10);
  expect(read()).toBe(expected);
}

function mockFetch(handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>) {
  return spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(handler, { preconnect: fetch.preconnect }),
  );
}

const silence = Buffer.alloc(160, 0xff);
const voiceFrame = (amplitude: number) =>
  phonePcmToMuLaw(Int16Array.from({ length: 160 }, (_, i) => Math.sin((i * Math.PI) / 9) * amplitude));

test('splits 8 kHz turns across carrier chunk boundaries and suppresses continuous background noise', () => {
  const calls: Buffer[] = [];
  let starts = 0;
  const detector = createReceptionUtteranceDetector({
    onStart: () => {
      starts++;
    },
    onUtterance: (audio) => calls.push(audio),
  });
  const steadyNoise = voiceFrame(1_500);
  for (let i = 0; i < 1_800; i++) detector.push(steadyNoise);
  expect(starts).toBe(0);
  expect(calls).toHaveLength(0);
  const speech = Buffer.concat(Array.from({ length: 12 }, (_, i) => voiceFrame(i % 2 ? 3_100 : 4_900)));
  for (let i = 0; i < speech.length; i += 113) detector.push(speech.subarray(i, i + 113));
  for (let i = 0; i < 28; i++) detector.push(steadyNoise);
  expect(starts).toBe(1);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.includes(speech)).toBe(true);
  expect(calls[0]!.length / 160).toBeLessThan(25);
});

function liveMessage(value: Partial<LiveServerMessage>) {
  return Object.assign(new LiveServerMessage(), value);
}

function upgradeStatus(wsUrl: string): Promise<number | undefined> {
  const url = new URL(wsUrl);
  url.protocol = 'http:';
  return new Promise((resolve, reject) => {
    const probe = request(url, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });
    probe.once('response', (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    probe.once('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET') resolve(undefined);
      else reject(error);
    });
    probe.setTimeout(1_000, () => probe.destroy());
    probe.end();
  });
}

describe('reception audio format', () => {
  test('interpolates 8 kHz μ-law samples into 16 kHz little-endian PCM', () => {
    const pcm = callerAudioToPcm(Buffer.from([0xff, 0xbf, 0x3f]));
    const samples = Array.from({ length: 6 }, (_, index) => pcm.readInt16LE(index * 2));
    expect(samples).toEqual([0, 990, 1980, 0, -1980, -1980]);
  });

  test('downsamples assistant audio across provider chunk boundaries and resets on barge-in', () => {
    const encoder = createAssistantAudioEncoder();
    const sample = Buffer.from([0xbc, 0x07]); // 1980
    expect(encoder.encode(sample)).toEqual(Buffer.alloc(0));
    expect(encoder.encode(Buffer.concat([sample, sample]))).toEqual(Buffer.from([0xbf]));
    encoder.encode(sample);
    encoder.reset();
    expect(encoder.encode(Buffer.alloc(6))).toEqual(Buffer.from([0xff]));
  });
});

describe('reception call stream', () => {
  test('uses the prerecorded Hindi greeting when live calling is off', () => {
    const live = createReceptionLive(publicBaseUrl, { env: {} });
    const xml = receptionReplyXml({ live, callId: randomUUID(), callerNumber: '', publicBaseUrl });
    expect(xml).toBe('<Play>https://example.test/api/audio/chintu-reception/hello-hi-v1.wav</Play><Hangup/>');
  });

  test('uses the prerecorded greeting when DeepSeek is selected without credentials', () => {
    const live = createReceptionLive(publicBaseUrl, {
      env: { ...env, CHINTU_LIVE_PROVIDER: 'deepseek-flash' },
      speak: async () => new Int16Array(1),
    });
    const xml = receptionReplyXml({ live, callId: randomUUID(), callerNumber: '', publicBaseUrl });
    expect(xml).toBe('<Play>https://example.test/api/audio/chintu-reception/hello-hi-v1.wav</Play><Hangup/>');
  });

  test('requires a signed single-use upgrade ticket', async () => {
    const live = createReceptionLive(publicBaseUrl, { env })!;
    const server = createServer();
    live.attach(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a test server port');
    const callId = randomUUID();
    const callerNumber = '+919876543210';
    const validUrl = live.issueStreamUrl(callId, callerNumber)!;
    const localUrl = validUrl.replace('wss://example.test', `ws://127.0.0.1:${address.port}`);
    try {
      expect(validUrl).not.toContain(callId);
      expect(validUrl).not.toContain(callerNumber);
      const xml = receptionReplyXml({ live, callId, callerNumber, publicBaseUrl });
      expect(xml).toMatch(/<Stream bidirectional="true".*audio\/x-mulaw;rate=8000/);
      expect(xml).toMatch(/<\/Stream><Hangup\/>$/);
      expect(xml).not.toContain('<Play>');

      const tampered = new URL(localUrl);
      const ticket = tampered.searchParams.get('ticket')!;
      tampered.searchParams.set(
        'ticket',
        `${ticket.slice(0, 25)}${ticket[25] === 'A' ? 'B' : 'A'}${ticket.slice(26)}`,
      );
      expect(await upgradeStatus(tampered.toString())).not.toBe(101);

      const carrier = new WebSocket(localUrl);
      await once(carrier, 'open');
      expect(await upgradeStatus(localUrl)).not.toBe(101);
      carrier.terminate();
    } finally {
      await live.close();
      server.close();
    }
  });

  test('starts a signed Gemini call with a numeric Plivo stream account identifier', async () => {
    const live = createReceptionLive(publicBaseUrl, {
      env,
      connectGemini: async (params) => {
        params.callbacks.onmessage(liveMessage({ setupComplete: {} }));
        return {
          sendRealtimeInput: () =>
            params.callbacks.onmessage(
              liveMessage({
                serverContent: {
                  modelTurn: {
                    parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAAAAAA' } }],
                  },
                },
              }),
            ),
          sendToolResponse: () => {},
          close: () => {},
        };
      },
    })!;
    const server = createServer();
    live.attach(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a test server port');
    const callId = randomUUID();
    const url = live
      .issueStreamUrl(callId, '')!
      .replace('wss://example.test', `ws://127.0.0.1:${address.port}`);
    const carrier = new WebSocket(url);
    try {
      await once(carrier, 'open');
      const outcome = Promise.race([
        once(carrier, 'message').then(([raw]) => JSON.parse(raw.toString()).event),
        once(carrier, 'close').then(() => 'closed'),
      ]);
      carrier.send(
        JSON.stringify({
          event: 'start',
          start: {
            callId,
            streamId: randomUUID(),
            accountId: '155747',
            mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 },
          },
        }),
      );
      expect(await outcome).toBe('playAudio');
    } finally {
      carrier.terminate();
      await live.close();
      server.close();
    }
  });

  async function testPlivoSignup(provider: 'deepseek-flash' | 'gemini-flash-lite') {
    const gemini = provider === 'gemini-flash-lite';
    const textEndpoint = gemini
      ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
      : 'https://api.deepseek.com/chat/completions';
    const requests: Array<{ url: string; body: any; headers: Headers }> = [];
    const spoken: string[] = [];
    const reply = 'मैंने रमन सुना। क्या यही आपका नाम है?';
    const samples = new Int16Array(8_000);
    samples[0] = 1_980;
    const supplier = mockFetch(async (url, request) => {
      requests.push({
        url: String(url),
        body: JSON.parse(String(request?.body)),
        headers: new Headers(request?.headers),
      });
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ action: 'provide', evidence: 'रमन' }) } }],
      });
    });
    let connection: LiveConnectParameters | undefined;
    const sendRealtimeInput = spyOn({ sendRealtimeInput: (_input: object) => {} }, 'sendRealtimeInput');
    const session = { sendRealtimeInput, sendToolResponse: () => {}, close: () => {} };
    const live = createReceptionLive(publicBaseUrl, {
      env: {
        ...env,
        CHINTU_LIVE_PROVIDER: provider,
        DEEPSEEK_API_KEY: gemini ? undefined : 'test-deepseek-key',
      },
      speak: async (text) => {
        spoken.push(text);
        return samples;
      },
      connectGemini: async (params) => {
        connection = params;
        params.callbacks.onmessage(liveMessage({ setupComplete: {} }));
        return session;
      },
    })!;
    const server = createServer();
    live.attach(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a test server port');
    const callId = randomUUID();
    const streamId = randomUUID();
    const callback = live
      .issueStreamUrl(callId, '')!
      .replace('wss://example.test', `ws://127.0.0.1:${address.port}`);
    const carrier = new WebSocket(callback);
    const sent: Array<{
      event: string;
      name?: string;
      media?: { contentType: string; sampleRate: number; payload: string };
    }> = [];
    carrier.on('message', (raw) => sent.push(JSON.parse(raw.toString())));
    try {
      await once(carrier, 'open');
      carrier.send(
        JSON.stringify({
          event: 'start',
          start: {
            callId,
            streamId,
            accountId: env.PLIVO_AUTH_ID,
            mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 },
          },
        }),
      );
      await waitFor(() => sent.length, 5);
      expect(connection?.model).toBe('gemini-3.5-transcribe-live');
      expect(connection?.config?.responseModalities).toEqual([Modality.TEXT]);
      expect(spoken[0]).toContain('आपका नाम क्या है?');
      expect(sent[0]?.media).toMatchObject({ contentType: 'audio/x-mulaw', sampleRate: 8000 });
      expect(Buffer.from(sent[0]!.media!.payload, 'base64')[0]).toBe(0xbf);

      for (let frame = 0; frame < 5; frame++) {
        carrier.send(
          JSON.stringify({
            event: 'media',
            streamId,
            media: {
              track: 'inbound',
              payload: Buffer.alloc(160, 0xbf).toString('base64'),
            },
          }),
        );
      }
      await waitFor(() => sendRealtimeInput.mock.calls.length, 1);
      expect(sendRealtimeInput.mock.calls[0]?.[0]).toEqual({
        audio: {
          mimeType: 'audio/pcm;rate=16000',
          data: callerAudioToPcm(Buffer.alloc(800, 0xbf)).toString('base64'),
        },
      });
      connection?.callbacks.onmessage(
        liveMessage({ serverContent: { interimInputTranscription: { text: 'नमस्ते' } } }),
      );
      await waitFor(() => sent[5]?.event, 'clearAudio');
      expect(requests).toHaveLength(0);
      const transcript = 'नमस्ते, मेरा नाम रमन है।';
      connection?.callbacks.onmessage(
        liveMessage({ serverContent: { inputTranscription: { text: transcript } } }),
      );
      await waitFor(() => sent.length, 12);
      expect(sent.at(-1)).toMatchObject({ event: 'checkpoint', name: 'intake-1' });
      expect(requests[0]).toMatchObject({
        url: textEndpoint,
        body: {
          ...(gemini
            ? {
                model: 'gemini-3.1-flash-lite',
                reasoning_effort: 'minimal',
                response_format: { type: 'json_schema' },
              }
            : {
                model: 'deepseek-flash',
                thinking: { type: 'disabled' },
                response_format: { type: 'json_object' },
              }),
          messages: [
            expect.objectContaining({ role: 'system' }),
            {
              role: 'user',
              content: transcript,
            },
          ],
        },
      });
      expect(requests[0]?.headers.get('authorization')).toBe(
        `Bearer ${gemini ? env.GEMINI_API_KEY : 'test-deepseek-key'}`,
      );
      expect(JSON.stringify(requests[0]?.body)).not.toContain(callId);
      expect(spoken[1]).toBe(reply);
    } finally {
      carrier.terminate();
      await live.close();
      server.close();
      supplier.mockRestore();
    }
  }

  test('routes signed Plivo signup through DeepSeek Flash', () => testPlivoSignup('deepseek-flash'));
  test('routes signed Plivo signup through Gemini Flash-Lite without a DeepSeek key', () =>
    testPlivoSignup('gemini-flash-lite'));

  test('keeps the Plivo stream open after a failed turn and answers a business question during signup', async () => {
    const question = 'Can you handle calls for my shop?';
    const answer = 'Chintu can handle incoming calls for your shop once you set it up in the app.';
    const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });
    const requests: Array<{ response_format?: unknown; messages: Array<{ content: string }> }> = [];
    const supplier = mockFetch(async (_url, request) => {
      const body = JSON.parse(String(request?.body));
      requests.push(body);
      if (requests.length === 1) return new Response(null, { status: 503 });
      if (body.response_format)
        return reply(JSON.stringify({ action: 'help', evidence: question, language: 'en' }));
      return reply(answer);
    });
    const spoken: string[] = [];
    let connection: LiveConnectParameters | undefined;
    const live = createReceptionLive(publicBaseUrl, {
      env: { ...env, CHINTU_LIVE_PROVIDER: 'gemini-flash-lite' },
      speak: async (text) => {
        spoken.push(text);
        return new Int16Array(160);
      },
      connectGemini: async (params) => {
        connection = params;
        params.callbacks.onmessage(liveMessage({ setupComplete: {} }));
        return { sendRealtimeInput: () => {}, sendToolResponse: () => {}, close: () => {} };
      },
    })!;
    const server = createServer();
    live.attach(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const callId = randomUUID();
    const streamId = randomUUID();
    const carrier = new WebSocket(live.issueStreamUrl(callId, '')!.replace('wss://example.test', `ws://127.0.0.1:${port}`));
    const received: string[] = [];
    carrier.on('message', (raw) => received.push(JSON.parse(raw.toString()).event));
    const transcript = (text: string) => connection!.callbacks.onmessage(
      liveMessage({ serverContent: { inputTranscription: { text } } }),
    );
    const played = () => received.filter((event) => event === 'playAudio').length;
    try {
      await once(carrier, 'open');
      carrier.send(JSON.stringify({
        event: 'start',
        start: { callId, streamId, accountId: env.PLIVO_AUTH_ID, mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } },
      }));
      await waitFor(played, 1);
      transcript('नमस्ते');
      await waitFor(played, 2);
      expect(spoken[1]).toBe(receptionCopy.hi.retryPrompt);
      expect(carrier.readyState).toBe(WebSocket.OPEN);
      transcript(question);
      await waitFor(played, 3);
      expect(spoken[2]).toBe(answer);
      expect(requests[1]?.response_format).toBeDefined();
      expect(requests[2]?.messages.at(-1)?.content).toBe(question);
      expect(requests[2]?.response_format).toBeUndefined();
      expect(carrier.readyState).toBe(WebSocket.OPEN);
    } finally {
      carrier.terminate();
      await live.close();
      server.close();
      supplier.mockRestore();
    }
  });
});

test('runs signed Plivo signup over only OpenRouter, keeping Kannada evidence and a signed returning greeting', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'chintu-openrouter-reception-'));
  const profiles = createReceptionProfileStore(directory);
  const callerNumber = '+12025550126';
  let preference: string | null = null;
  let legacyCalls = 0;
  const requests: Array<{ url: string; body: any; headers: Headers }> = [];
  const transcripts = [
    'ನಮಸ್ಕಾರ, ನನ್ನ ಹೆಸರು ಅರುಣ್.',
    'ಹೌದು, ಅದೇ ನನ್ನ ಹೆಸರು. ಕನ್ನಡದಲ್ಲಿ ಮಾತನಾಡಿ.',
    'ನಾನು ಮೈಸೂರು ನಗರದಿಂದ ಕರೆ ಮಾಡುತ್ತಿದ್ದೇನೆ.',
    'ಹೌದು, ಸರಿಯಾಗಿದೆ.',
  ];
  const classifications = [
    { action: 'provide', evidence: 'ಅರುಣ್', language: null, languageRequested: false },
    { action: 'yes', evidence: 'ಹೌದು', language: 'kn', languageRequested: true },
    { action: 'provide', evidence: 'ಮೈಸೂರು', language: 'kn', languageRequested: false },
    { action: 'yes', evidence: 'ಹೌದು', language: 'kn', languageRequested: false },
  ];
  const localized = [
    'ಅರುಣ್ ಎಂದು ಕೇಳಿದೆ. ಅದು ನಿಮ್ಮ ಹೆಸರೇ?',
    'ನೀವು ಯಾವ ನಗರದಿಂದ ಕರೆ ಮಾಡುತ್ತಿದ್ದೀರಿ?',
    'ಮೈಸೂರು ಎಂದು ಕೇಳಿದೆ. ನೀವು ಅಲ್ಲಿಂದ ಕರೆ ಮಾಡುತ್ತಿದ್ದೀರಾ?',
    'ನಿಮ್ಮ ನೋಂದಣಿ ವಿವರಗಳನ್ನು ಉಳಿಸಿದ್ದೇನೆ. ನಾನು ಹೇಗೆ ಸಹಾಯ ಮಾಡಲಿ?',
  ];
  let speechCount = 0;
  let classificationCount = 0;
  let translationCount = 0;
  const pcm = Buffer.alloc(4_800, 0x04);
  const completion = (text: string) => Response.json({ choices: [{ message: { content: text } }] });
  const supplier = mockFetch(async (url, request) => {
    const endpoint = String(url);
    const body = JSON.parse(String(request?.body));
    requests.push({ url: endpoint, body, headers: new Headers(request?.headers) });
    switch (endpoint) {
      case 'https://openrouter.ai/api/v1/audio/speech':
        return new Response(pcm, { headers: { 'Content-Type': 'audio/pcm; rate=24000; channels=1' } });
      case 'https://openrouter.ai/api/v1/audio/transcriptions': {
        const ordinal = speechCount++;
        return Response.json({
          text: transcripts[ordinal],
          ...(ordinal === 0 ? {} : { language: 'Kannada' }),
        });
      }
      case 'https://openrouter.ai/api/v1/chat/completions':
        return body.response_format
          ? completion(JSON.stringify(classifications[classificationCount++]))
          : completion(localized[translationCount++]!);
      default:
        throw new Error('Unexpected provider destination');
    }
  });
  const live = createReceptionLive(publicBaseUrl, {
    env: {
      PLIVO_AUTH_ID: env.PLIVO_AUTH_ID,
      PLIVO_AUTH_TOKEN: env.PLIVO_AUTH_TOKEN,
      CHINTU_LIVE_ENABLED: 'true',
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
    intakeProfiles: profiles,
    callerLanguage: {
      getPreferredCallerLanguage: async () => preference,
      setCallerLanguage: async (_number, language) => (preference = language),
    },
    speak: async () => {
      legacyCalls++;
      throw new Error('Legacy speech must not be used');
    },
    connectGemini: async () => {
      legacyCalls++;
      throw new Error('Gemini socket must not be used');
    },
  })!;
  const server = createServer();
  live.attach(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a test server port');
  const callId = randomUUID();
  const streamId = randomUUID();
  const callback = live
    .issueStreamUrl(callId, callerNumber)!
    .replace('wss://example.test', 'ws://127.0.0.1:' + address.port);
  const carrier = new WebSocket(callback);
  const received: Array<{ event: string; streamId?: string; name?: string }> = [];
  carrier.on('message', (message) => received.push(JSON.parse(String(message))));
  const send = (message: object) => carrier.send(JSON.stringify(message));
  const checkpoints = () => received.filter((frame) => frame.event === 'checkpoint');
  const replies = () => received.filter((frame) => frame.event === 'playAudio').length;
  const media = (payload: Buffer) =>
    send({
      event: 'media',
      streamId,
      media: { track: 'inbound', payload: payload.toString('base64') },
    });
  const utterance = () => {
    for (let i = 0; i < 10; i++) media(voiceFrame(i % 2 ? 950 : 2_100));
    for (let i = 0; i < 29; i++) media(silence);
  };
  try {
    expect(await live.openingGreeting(callId, callerNumber)).toBeUndefined();
    await once(carrier, 'open');
    send({
      event: 'start',
      start: {
        callId,
        streamId,
        accountId: env.PLIVO_AUTH_ID,
        mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 },
      },
    });
    await waitFor(replies, 1);
    expect(requests[0]?.body.input).toContain('आपका नाम क्या है?');

    for (let i = 0; i < 60; i++) media(silence);
    utterance();
    await waitFor(() => checkpoints().length, 1);
    expect(await profiles.get(callerNumber)).toBeUndefined();
    send({ event: 'played', streamId, name: checkpoints()[0]?.name });
    utterance();
    await waitFor(replies, 3);
    expect((await profiles.get(callerNumber))?.name).toBe('ಅರುಣ್');
    utterance();
    await waitFor(() => checkpoints().length, 2);
    send({ event: 'playedStream', streamId, name: checkpoints()[1]?.name });
    utterance();
    await waitFor(replies, 5);
    expect(await profiles.get(callerNumber)).toMatchObject({ name: 'ಅರುಣ್', location: 'ಮೈಸೂರು' });
    expect(received.some((frame) => frame.event === 'clearAudio')).toBe(true);

    const stt = requests.filter(({ url }) => url.endsWith('/audio/transcriptions'));
    expect(stt).toHaveLength(4);
    expect(stt[0]?.body).toMatchObject({
      model: openRouterModels.receptionTranscription,
      input_audio: { format: 'wav' },
    });
    expect(stt[0]?.body).not.toHaveProperty('language');
    expect(stt[1]?.body).not.toHaveProperty('language');
    expect(stt[2]?.body.language).toBe('kn');
    expect(stt[3]?.body.language).toBe('kn');
    expect(stt[0]?.body).not.toHaveProperty('response_format');
    const wav = parseWav(Buffer.from(stt[0]!.body.input_audio.data, 'base64'));
    expect(wav.sampleRate).toBe(16_000);
    expect(wav.samples.some((sample) => Math.abs(sample) > 900)).toBe(true);
    const chat = requests.find(({ body }) => body.response_format?.type === 'json_schema');
    expect(chat?.body.messages.at(-1)).toEqual({ role: 'user', content: transcripts[0] });
    expect(chat?.body.response_format.json_schema.strict).toBe(true);
    expect(chat?.body.response_format.json_schema.schema.required).toContain('languageRequested');
    expect(chat?.body.provider.require_parameters).toBe(true);
    expect(
      requests
        .filter(({ url }) => url.endsWith('/audio/speech'))
        .slice(1)
        .map(({ body }) => body.input),
    ).toEqual(localized);
    expect(
      requests
        .filter(({ url }) => url.endsWith('/audio/speech'))
        .slice(1)
        .every(({ body }) => body.instructions.includes('kn-IN')),
    ).toBe(true);

    expect(preference).toBeNull();
    preference = 'kn-IN';
    const returningId = randomUUID();
    const opening = await live.openingGreeting(returningId, callerNumber);
    const source = opening?.match(/<Play>(.*)<\/Play>/)?.[1];
    expect(source).toBeDefined();
    expect(opening).not.toContain('<Speak');
    expect(opening).not.toContain(callerNumber);
    expect(opening).not.toContain(returningId);
    expect(await live.openingGreeting(returningId, callerNumber)).toBe(opening);
    const token = new URL(source!).pathname.split('/').at(-1)!;
    expect(parseWav(live.getOpeningAudio(token)!).sampleRate).toBe(8_000);
    const wrongToken = (token.startsWith('A') ? 'B' : 'A') + token.slice(1);
    expect(live.getOpeningAudio(wrongToken)).toBeUndefined();
    expect(requests.at(-1)?.body.input).toBe('ನಮಸ್ಕಾರ, ಅರುಣ್.');
    expect(requests.at(-1)?.body.instructions).toContain('kn-IN');
    expect(requests.filter(({ url }) => url.endsWith('/audio/speech'))).toHaveLength(6);
    expect(legacyCalls).toBe(0);
    for (const { url, body, headers } of requests) {
      expect(new URL(url).hostname).toBe('openrouter.ai');
      expect(headers.get('authorization')).toBe('Bearer test-openrouter-key');
      expect(body.provider.data_collection).toBe('deny');
      expect(JSON.stringify(body)).not.toContain(callId);
      expect(JSON.stringify(body)).not.toContain(callerNumber);
    }
  } finally {
    carrier.terminate();
    await live.close();
    server.close();
    supplier.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test('pins WhatsApp consent to the static Tamil audio and a played checkpoint', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'chintu-openrouter-consent-'));
  const profiles = createReceptionProfileStore(directory);
  const callerNumber = '+12025550125';
  await profiles.update(callerNumber, (current) => ({ ...current, name: 'அருண்', location: 'சென்னை' }));
  const queued: Array<string | undefined> = [];
  const intake = await openReceptionIntake({
    callerNumber,
    callId: randomUUID(),
    language: 'ta',
    languages: ['ta', 'en'],
    store: profiles,
    queueDetailsForm: async ({ language }) => {
      queued.push(language);
      return 'queued';
    },
  });
  const requests: any[] = [];
  const supplier = mockFetch(async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    requests.push(body);
    const content = body.response_format
      ? JSON.stringify({ action: 'yes', evidence: 'Yes', language: 'en', languageRequested: false })
      : 'விவரப் படிவத்தைக் கேட்டுள்ளேன்.';
    return Response.json({ choices: [{ message: { content } }] });
  });
  const spoken: Array<[string, string | undefined]> = [];
  const checkpoints: string[] = [];
  let failures = 0;
  const conversation = createReceptionConversation({
    openRouter: createOpenRouterClient({ apiKey: 'mock-openrouter' }),
    system: 'Chintu',
    languages: ['ta', 'en'],
    language: 'ta',
    intake,
    speak: async (text, _signal, locale) => {
      spoken.push([text, locale]);
      return new Int16Array(160);
    },
    play: () => {},
    checkpoint: (name) => checkpoints.push(name),
    clearAudio: () => {},
    fail: () => {
      failures++;
    },
  });
  try {
    conversation.greet('Welcome', true);
    await waitFor(() => checkpoints.length, 1);
    expect(spoken[0]).toEqual([receptionCopy.ta.whatsappPermissionPrompt, 'ta']);
    expect(requests).toHaveLength(0);
    expect(queued).toHaveLength(0);
    conversation.onPlayedCheckpoint(checkpoints[0]!);
    conversation.onTranscript('Yes', 'en');
    await waitFor(() => spoken.length, 2);
    expect(queued).toEqual(['ta']);
    expect(failures).toBe(0);
  } finally {
    conversation.close();
    supplier.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(['name', 'location'] as const)(
  'refuses to checkpoint a localized %s read-back that omits the exact candidate',
  async (field) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'chintu-openrouter-readback-'));
    const profiles = createReceptionProfileStore(directory);
    const callerNumber = '+12025550124';
    if (field === 'location')
      await profiles.update(callerNumber, (profile) => ({ ...profile, name: 'ಅರುಣ್' }));
    const intake = await openReceptionIntake({
      callerNumber,
      callId: randomUUID(),
      language: 'hi',
      languages: ['hi', 'kn'],
      store: profiles,
    });
    let classifications = 0;
    const candidate = field === 'name' ? 'ಅರುಣ್' : 'ಮೈಸೂರು';
    const supplier = mockFetch(async (_url, request) => {
      const body = JSON.parse(String(request?.body));
      if (body.response_format) classifications++;
      const content = body.response_format
        ? JSON.stringify({ action: 'provide', evidence: candidate, language: 'kn', languageRequested: false })
        : 'ರವಿ ಎಂದು ಕೇಳಿದೆ.';
      return Response.json({ choices: [{ message: { content } }] });
    });
    let failures = 0;
    const spoken: string[] = [];
    let checkpoints = 0;
    const conversation = createReceptionConversation({
      openRouter: createOpenRouterClient({ apiKey: 'mock-openrouter' }),
      system: 'Chintu',
      languages: ['hi', 'kn'],
      intake,
      speak: async (text) => {
        spoken.push(text);
        return new Int16Array(160);
      },
      play: () => {},
      checkpoint: () => {
        checkpoints++;
      },
      clearAudio: () => {},
      fail: () => {
        failures++;
      },
    });
    try {
      conversation.greet('Welcome');
      await waitFor(() => spoken.length, 1);
      conversation.onTranscript(candidate, 'kn');
      await waitFor(() => failures, 1);
      expect(checkpoints).toBe(0);
      conversation.onPlayedCheckpoint('intake-1');
      conversation.onTranscript('ಹೌದು', 'kn');
      await waitFor(() => failures, 2);
      expect(classifications).toBe(1);
      expect(spoken.slice(1)).toEqual([receptionCopy.kn.retryPrompt, receptionCopy.kn.retryPrompt]);
      expect(checkpoints).toBe(0);
      expect((await profiles.get(callerNumber))?.[field]).toBeUndefined();
    } finally {
      conversation.close();
      supplier.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.each(['DeepSeek', 'OpenRouter'])(
  'returns a validated language tool result and aborts %s when the call closes',
  async (provider) => {
    const isOpenRouter = provider === 'OpenRouter';
    const requests: any[] = [];
    const reasoning = [{ type: 'reasoning.encrypted', data: 'opaque-provider-block' }];
    let lastSignal: AbortSignal | null | undefined;
    const supplier = mockFetch(async (_url, request) => {
      requests.push(JSON.parse(String(request?.body)));
      if (requests.length === 1) {
        const tool_calls = [
          {
            id: 'language-1',
            type: 'function',
            function: {
              name: 'remember_language',
              arguments: JSON.stringify({ language: 'kn' }),
            },
          },
        ];
        return Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls,
                ...(isOpenRouter ? { reasoning_details: reasoning } : {}),
              },
            },
          ],
        });
      }
      if (requests.length === 2) return Response.json({ choices: [{ message: { content: 'ಸರಿ.' } }] });
      lastSignal = request?.signal;
      return new Promise<Response>((_resolve, reject) =>
        lastSignal?.addEventListener('abort', () => reject(lastSignal?.reason), { once: true }),
      );
    });
    const saved: unknown[] = [];
    const spoken: string[] = [];
    const locales: unknown[] = [];
    let failures = 0;
    const conversation = createReceptionConversation({
      ...(isOpenRouter
        ? { openRouter: createOpenRouterClient({ apiKey: 'test-key' }) }
        : { apiKey: 'test-key' }),
      system: 'Chintu',
      languages: ['hi', 'kn'],
      language: 'hi',
      rememberLanguage: async (language) => {
        saved.push(language);
        return true;
      },
      speak: async (text, _signal, language) => {
        spoken.push(text);
        locales.push(language);
        return new Int16Array(160);
      },
      play: () => {},
      clearAudio: () => {},
      fail: () => {
        failures++;
      },
    });
    try {
      conversation.greet('Hello.');
      conversation.onTranscript('Remember Kannada for future calls.');
      await waitFor(() => spoken.length, 2);
      expect(saved).toEqual(['kn']);
      expect(locales).toEqual(['hi', 'kn']);
      expect(requests[1].messages.at(-1)).toEqual({
        role: 'tool',
        tool_call_id: 'language-1',
        content: '{"saved":true}',
      });
      if (isOpenRouter) {
        expect(requests[1].messages.at(-2).reasoning_details).toEqual(reasoning);
        expect(requests[1].tool_choice).toBe('none');
      }
      conversation.onTranscript('Another question.');
      await waitFor(() => requests.length, 3);
      expect(requests[2].messages[0].content).toContain('Kannada');
      conversation.close();
      expect(lastSignal?.aborted).toBe(true);
      expect(failures).toBe(0);
    } finally {
      conversation.close();
      supplier.mockRestore();
    }
  },
);
