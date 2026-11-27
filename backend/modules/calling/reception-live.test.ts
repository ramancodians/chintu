import { describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { WebSocket } from 'ws';
import { callerAudioToPcm, createAssistantAudioEncoder } from './reception-live-audio';
import { createReceptionLive, receptionReplyXml } from './reception-live';

const publicBaseUrl = 'https://example.test';
const env = {
  CHINTU_LIVE_ENABLED: 'true',
  GEMINI_API_KEY: 'test-key-never-used',
  PLIVO_AUTH_ID: 'test-account',
  PLIVO_AUTH_TOKEN: 'test-secret',
};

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
});
