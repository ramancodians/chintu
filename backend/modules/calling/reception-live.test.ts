import { LiveServerMessage, Modality, type LiveConnectParameters } from '@google/genai';
import { describe, expect, spyOn, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { WebSocket } from 'ws';
import { synthesizeReceptionSpeech } from '../audio-maker';
import { createReceptionConversation } from './reception-conversation';
import { callerAudioToPcm, createAssistantAudioEncoder } from './reception-live-audio';
import { createReceptionLive, receptionReplyXml } from './reception-live';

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
      expect(xml).toContain('/hello-hi-v1.wav</Play><Hangup/>');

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
    const apiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-tts-key';
    const requests: Array<{ url: string; body: any; headers: Headers }> = [];
    const reply = 'मैंने रमन सुना। क्या यही आपका नाम है?';
    const pcmWav = Buffer.alloc(44 + 8_000 * 2);
    pcmWav.write('RIFF', 0);
    pcmWav.writeUInt32LE(pcmWav.length - 8, 4);
    pcmWav.write('WAVEfmt ', 8);
    pcmWav.writeUInt32LE(16, 16);
    pcmWav.writeUInt16LE(1, 20);
    pcmWav.writeUInt16LE(1, 22);
    pcmWav.writeUInt32LE(8_000, 24);
    pcmWav.writeUInt32LE(16_000, 28);
    pcmWav.writeUInt16LE(2, 32);
    pcmWav.writeUInt16LE(16, 34);
    pcmWav.write('data', 36);
    pcmWav.writeUInt32LE(pcmWav.length - 44, 40);
    pcmWav.writeInt16LE(1_980, 44);
    const supplier = mockFetch(async (url, request) => {
      requests.push({
        url: String(url),
        body: JSON.parse(String(request?.body)),
        headers: new Headers(request?.headers),
      });
      return String(url) === textEndpoint
        ? Response.json({
            choices: [{ message: { content: JSON.stringify({ action: 'provide', evidence: 'रमन' }) } }],
          })
        : Response.json({ steps: [{ content: [{ type: 'audio', data: pcmWav.toString('base64') }] }] });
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
      speak: synthesizeReceptionSpeech,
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
      expect(requests[0]?.body).toMatchObject({ model: 'gemini-3.8-flash-tts', store: false });
      expect(requests[0]?.body.input[0].content[0].text).toContain('आपका नाम क्या है?');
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
      expect(requests).toHaveLength(1);
      const transcript = 'नमस्ते, मेरा नाम रमन है।';
      connection?.callbacks.onmessage(
        liveMessage({ serverContent: { inputTranscription: { text: transcript } } }),
      );
      await waitFor(() => sent.length, 12);
      expect(sent.at(-1)).toMatchObject({ event: 'checkpoint', name: 'intake-1' });
      expect(requests[1]).toMatchObject({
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
      expect(requests[1]?.headers.get('authorization')).toBe(
        `Bearer ${gemini ? env.GEMINI_API_KEY : 'test-deepseek-key'}`,
      );
      expect(JSON.stringify(requests[1]?.body)).not.toContain(callId);
      expect(requests[2]?.body.input[0].content[0].text).toBe(reply);
      expect(requests[2]?.headers.get('x-goog-api-key')).toBe('test-tts-key');
    } finally {
      carrier.terminate();
      await live.close();
      server.close();
      supplier.mockRestore();
      if (apiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = apiKey;
    }
  }

  test('routes signed Plivo signup through DeepSeek Flash', () => testPlivoSignup('deepseek-flash'));
  test('routes signed Plivo signup through Gemini Flash-Lite without a DeepSeek key', () =>
    testPlivoSignup('gemini-flash-lite'));
});

test('returns a validated language tool result and aborts DeepSeek when the call closes', async () => {
  const requests: any[] = [];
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
      return Response.json({ choices: [{ message: { content: null, tool_calls } }] });
    }
    if (requests.length === 2) return Response.json({ choices: [{ message: { content: 'ಸರಿ.' } }] });
    lastSignal = request?.signal;
    return new Promise<Response>((_resolve, reject) =>
      lastSignal?.addEventListener('abort', () => reject(lastSignal?.reason), { once: true }),
    );
  });
  const saved: unknown[] = [];
  const spoken: string[] = [];
  let failures = 0;
  const conversation = createReceptionConversation({
    apiKey: 'test-key',
    system: 'Chintu',
    languages: ['hi', 'kn'],
    rememberLanguage: async (language) => {
      saved.push(language);
      return true;
    },
    speak: async (text) => {
      spoken.push(text);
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
    expect(requests[1].messages.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'language-1',
      content: '{"saved":true}',
    });
    conversation.onTranscript('Another question.');
    await waitFor(() => requests.length, 3);
    conversation.close();
    expect(lastSignal?.aborted).toBe(true);
    expect(failures).toBe(0);
  } finally {
    conversation.close();
    supplier.mockRestore();
  }
});
