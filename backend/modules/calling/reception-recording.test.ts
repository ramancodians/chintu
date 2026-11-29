import { expect, test } from 'bun:test';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { chintuLanguage } from '../../../shared/locales';
import { encodeWav } from '../audio-maker/wav';
import { createIvrRouter } from './ivr-router';
import { createReceptionLive } from './reception-live';
import { createReceptionProfileStore } from './reception-profile';
import {
  createReceptionRecording,
  createReceptionRecordingRouter,
  RECEPTION_RECORDING_ROUTE,
} from './reception-recording';

const origin = 'https://chintu.example';
const token = 'mock-plivo-token';
const env = { CHINTU_RECORDING_ENABLED: 'true', PLIVO_AUTH_TOKEN: token };

test('a signed answer says the confirmed name before the recording notice and carries it through continuation', async () => {
  await fixture(async (root, noticeFile) => {
    await writeFile(path.join(root, 'recording-notice-ta-v1.wav'), await readFile(noticeFile));
    const caller = '+919876543210';
    const reception = '+912269874569';
    const profiles = createReceptionProfileStore(path.join(root, 'profiles'));
    await profiles.update(caller, (profile) => ({ ...profile, name: 'रमन' }));
    const live = createReceptionLive(origin, {
      intakeProfiles: profiles,
      env: { ...env, CHINTU_LIVE_ENABLED: 'true', GEMINI_API_KEY: 'mock-key', PLIVO_AUTH_ID: 'mock-account' },
    })!;
    const recording = createReceptionRecording({
      publicBaseUrl: origin, env, directory: path.join(root, 'recording'), noticeFile,
    })!;
    const app = express();
    app.use('/api/calls/ivr', createIvrRouter({
      businessPhoneNumber: { findUnique: async () => null },
    } as unknown as Parameters<typeof createIvrRouter>[0], {
      liveIvr: async () => null,
      publicBaseUrl: origin,
      receptionNumber: reception,
      receptionGreeting: live.openingGreeting,
      receptionNotice: (callId, greetedByIvr, callerNumber) =>
        recording.noticeXml(callId, greetedByIvr, chintuLanguage(callerNumber === caller.slice(1) ? 'ta-IN' : undefined)),
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test listener did not bind');
    const previousToken = process.env.PLIVO_AUTH_TOKEN;
    process.env.PLIVO_AUTH_TOKEN = token;
    const route = '/api/calls/ivr/answer';
    const nonce = 'mock-nonce';
    const signature = createHmac('sha256', token).update(`${origin}${route}${nonce}`).digest('base64');
    const post = (callId: string, from: string) => fetch(`http://127.0.0.1:${address.port}${route}`, {
      method: 'POST',
      headers: { 'X-Plivo-Signature-V2': signature, 'X-Plivo-Signature-V2-Nonce': nonce },
      body: new URLSearchParams({ CallUUID: callId, From: from, To: reception }),
    });
    try {
      const knownCall = randomUUID();
      const known = await post(knownCall, caller.substring(1));
      expect(known.status).toBe(200);
      const knownXml = await known.text();
      expect(knownXml).toContain('<Speak voice="Polly.Aditi" language="hi-IN">नमस्ते, रमन।</Speak><GetDigits');
      expect(knownXml).toContain('recording-notice-ta-v1.wav');
      expect(await recording.continueCall(knownCall, '2')).toEqual({ greetedByIvr: true });
      expect(await recording.open(knownCall)).toBeUndefined();
      const unknownCall = randomUUID();
      const unknown = await post(unknownCall, '+919876543211');
      expect(unknown.status).toBe(200);
      const unknownXml = await unknown.text();
      expect(unknownXml).toContain('<Response><GetDigits');
      expect(unknownXml).toContain('recording-notice-hi-kn-v1.wav');
      expect(await recording.continueCall(unknownCall, '')).toEqual({ greetedByIvr: false });
    } finally {
      if (previousToken === undefined) delete process.env.PLIVO_AUTH_TOKEN;
      else process.env.PLIVO_AUTH_TOKEN = previousToken;
      server.close();
      await live.close();
    }
  });
});

async function fixture(run: (root: string, noticeFile: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'chintu-capture-'));
  const noticeFile = path.join(root, 'mock-notice.wav');
  try {
    await writeFile(noticeFile, encodeWav({ sampleRate: 8000, samples: Int16Array.of(0, 1, 2) }));
    await run(root, noticeFile);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('pins the reviewed locale notice on retries and skips recording if it disappears', async () => {
  await fixture(async (root, noticeFile) => {
    const directory = path.join(root, 'private');
    const recording = createReceptionRecording({ publicBaseUrl: origin, env, directory, noticeFile })!;
    const localizedName = 'recording-notice-ta-v1.wav';
    const localizedFile = path.join(root, localizedName);
    await writeFile(localizedFile, await readFile(noticeFile));
    const recorded = randomUUID();
    const missingAtRetry = randomUUID();
    const missingAtContinuation = randomUUID();

    for (const callId of [recorded, missingAtRetry, missingAtContinuation]) {
      expect(await recording.noticeXml(callId, true, 'ta')).toContain(localizedName);
    }
    expect(await recording.noticeXml(recorded, false, 'kn')).toContain(localizedName);
    expect(await recording.continueCall(recorded, '')).toEqual({ greetedByIvr: true });
    expect(await recording.open(recorded)).toBeDefined();
    await rm(localizedFile);
    expect(await recording.noticeXml(missingAtRetry, true, 'kn')).toBeUndefined();

    for (const callId of [missingAtRetry, missingAtContinuation]) {
      expect(await recording.continueCall(callId, '')).toEqual({ greetedByIvr: true });
      expect(await recording.open(callId)).toBeUndefined();
      expect(JSON.parse(await readFile(path.join(directory, `${callId}.json`), 'utf8'))).toMatchObject({
        status: 'notice_unavailable',
        noticeName: localizedName,
      });
    }
  });
});

test('falls back for Hindi and Kannada and skips recording if another preferred notice is missing', async () => {
  await fixture(async (root, noticeFile) => {
    const directory = path.join(root, 'private');
    const recording = createReceptionRecording({ publicBaseUrl: origin, env, directory, noticeFile })!;
    for (const locale of ['hi', 'kn'] as const) {
      expect(await recording.noticeXml(randomUUID(), false, locale)).toContain('recording-notice-hi-kn-v1.wav');
    }

    const callId = randomUUID();
    expect(await recording.noticeXml(callId, true, 'or')).toBeUndefined();
    expect(await recording.continueCall(callId, '')).toEqual({ greetedByIvr: true });
    expect(await recording.open(callId)).toBeUndefined();
    await writeFile(path.join(root, 'recording-notice-or-v1.wav'), await readFile(noticeFile));
    expect(await recording.noticeXml(callId, true, 'or')).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(directory, `${callId}.json`), 'utf8'))).toMatchObject({
      status: 'notice_unavailable',
    });
  });
});

test('playing a notice lets the caller continue without a keypad step', async () => {
  await fixture(async (root, noticeFile) => {
    const directory = path.join(root, 'private');
    const recording = createReceptionRecording({ publicBaseUrl: origin, env, directory, noticeFile })!;
    const callId = randomUUID();
    const skipped = randomUUID();
    const action = `${RECEPTION_RECORDING_ROUTE}/continue/${callId}`;
    expect(await recording.noticeXml(callId)).toContain('recording-notice-hi-kn-v1.wav');
    expect(await recording.noticeXml(callId)).toContain('finishOnKey="none"');
    expect(await recording.noticeXml(callId)).toContain(
      `<Redirect method="POST">${origin}${action}</Redirect>`,
    );
    expect(await recording.open(callId)).toBeUndefined();
    await recording.noticeXml(skipped);

    const app = express().use(
      RECEPTION_RECORDING_ROUTE,
      createReceptionRecordingRouter(recording, () => '<Hangup/>'),
    );
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test listener did not bind');
    const port = address.port;
    async function post(
      route: string,
      uuid: string,
      digit?: string,
      sendSignature = true,
      signedDigit = digit,
    ) {
      const nonce = 'mock-nonce';
      const params = new URLSearchParams({ CallUUID: uuid, From: '+919876543210' });
      if (digit !== undefined) params.set('Digits', digit);
      const sortedParams = `CallUUID${uuid}${signedDigit === undefined ? '' : `Digits${signedDigit}`}From+919876543210`;
      const signature = createHmac('sha256', token)
        .update(`${origin}${route}?${sortedParams}.${nonce}`)
        .digest('base64');
      const result = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers: sendSignature
          ? { 'X-Plivo-Signature-V3': signature, 'X-Plivo-Signature-V3-Nonce': nonce }
          : {},
        body: params,
      });
      const body = await result.text();
      return { status: result.status, body };
    }
    try {
      expect((await post(action, callId, undefined, false)).status).toBe(403);
      expect((await post(action, callId, '2', true, '1')).status).toBe(403);
      expect((await post(action, skipped)).status).toBe(400);
      expect((await post(action, callId)).body).toContain('<Response><Hangup/></Response>');
      expect(await recording.open(callId)).toBeDefined();
      expect(await recording.open(callId)).toBeUndefined();
      expect((await post(`${RECEPTION_RECORDING_ROUTE}/continue/${skipped}`, skipped, '2')).status).toBe(200);
      expect(await recording.open(skipped)).toBeUndefined();
      expect((await readdir(directory)).sort()).toEqual([callId, skipped].map((id) => `${id}.json`).sort());
    } finally {
      server.close();
    }
  });
});

test('writes private stereo PCM audio and removes queued assistant audio on interruption', async () => {
  await fixture(async (root, noticeFile) => {
    let now = 200;
    const directory = path.join(root, 'private');
    const recording = createReceptionRecording({
      publicBaseUrl: origin,
      env,
      directory,
      noticeFile,
      now: () => now,
    })!;
    const id = randomUUID();
    await recording.noticeXml(id);
    await recording.continueCall(id, '');
    const capture = (await recording.open(id))!;
    capture.appendCaller(new Uint8Array(24).fill(0x80));
    capture.appendAssistant(new Uint8Array(24).fill(0x00));
    now += 1;
    capture.clearAssistant();
    now += 2;
    await capture.finish();
    await capture.finish();
    const recordingPath = path.join(directory, `${id}.wav`);
    const wav = await readFile(recordingPath);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.readInt16LE(44)).toBe(32124);
    expect(wav.readInt16LE(46)).toBe(-32124);
    expect(wav.readInt16LE(44 + 8 * 4)).toBe(32124);
    expect(wav.readInt16LE(46 + 8 * 4)).toBe(0);
    expect(JSON.parse(await readFile(path.join(directory, `${id}.json`), 'utf8'))).toMatchObject({
      status: 'recorded',
      durationMs: 3,
    });
    if (process.platform !== 'win32') expect((await stat(recordingPath)).mode & 0o777).toBe(0o600);
  });
});

test('opt-out, early hangup and a missing notice never leave audio', async () => {
  await fixture(async (root, noticeFile) => {
    const directory = path.join(root, 'private');
    const recording = createReceptionRecording({ publicBaseUrl: origin, env, directory, noticeFile })!;
    const early = randomUUID();
    await recording.noticeXml(early);
    await recording.hangup(early);
    await recording.continueCall(early, '');
    expect(await recording.open(early)).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(directory, `${early}.json`), 'utf8'))).toMatchObject({
      status: 'disconnected_before_recording',
    });
    const optedOut = randomUUID();
    await recording.noticeXml(optedOut);
    await recording.continueCall(optedOut, '');
    const capture = (await recording.open(optedOut))!;
    capture.appendCaller(new Uint8Array(24).fill(0x80));
    await capture.decline();
    await capture.finish();
    expect(JSON.parse(await readFile(path.join(directory, `${optedOut}.json`), 'utf8'))).toMatchObject({
      status: 'declined',
    });
    const lateOptOut = randomUUID();
    await recording.noticeXml(lateOptOut);
    await recording.continueCall(lateOptOut, '');
    await recording.continueCall(lateOptOut, '2');
    await recording.continueCall(lateOptOut, '');
    expect(await recording.open(lateOptOut)).toBeUndefined();
    await rm(noticeFile);
    const missing = randomUUID();
    expect(await recording.noticeXml(missing)).toBeUndefined();
    expect(await recording.continueCall(missing, '')).toEqual({ greetedByIvr: false });
    expect(await recording.open(missing)).toBeUndefined();
    expect(JSON.parse(await readFile(path.join(directory, `${missing}.json`), 'utf8'))).toMatchObject({
      status: 'notice_unavailable',
    });
    expect((await readdir(directory)).some((name) => name.endsWith('.wav'))).toBe(false);
    expect(await recording.noticeXml('../private')).toBeUndefined();
    expect(await recording.open('../private')).toBeUndefined();
  });
});
