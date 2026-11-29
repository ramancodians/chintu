import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openRouterModels } from '../../config/ai-models';
import { encodeWav, parseWav } from '../audio-maker/wav';
import { createReceptionTranscriber } from './reception-transcription';

const sampleRate = 8_000;
const output = {
  summary: 'The caller asked about Tuesday availability.',
  outcome: null,
  follow_ups: [],
};
const transcript = 'Is an appointment available on Tuesday?';
const speech = (text = transcript) => Response.json({ text });

function completedSummary(data = output) {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(data) } }],
  });
}

function stereoAudio() {
  const wav = encodeWav({ sampleRate, samples: Int16Array.of(200, 0, 0, 300) });
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32);
  return wav;
}

async function fixture(run: (directory: string, callId: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-transcription-'));
  const callId = randomUUID();
  try {
    await run(directory, callId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function setStatus(directory: string, callId: string, status: string, truncated = false) {
  await writeFile(
    path.join(directory, `${callId}.json`),
    JSON.stringify({ callId, status, updatedAt: new Date().toISOString(), truncated }),
  );
}

test('transcribes both channels and returns only the structured call result', async () => {
  await fixture(async (directory, callId) => {
    await setStatus(directory, callId, 'recorded', true);
    await writeFile(path.join(directory, `${callId}.wav`), stereoAudio());
    const routes: string[] = [];
    const provider = async (url: string | URL | Request, init?: RequestInit) => {
      routes.push(String(url));
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith('/audio/transcriptions')) {
        expect(body).toMatchObject({
          model: openRouterModels.transcription,
          input_audio: { format: 'wav' },
          provider: { data_collection: 'deny' },
        });
        expect(parseWav(Buffer.from(body.input_audio.data, 'base64')).samples).toEqual(
          Int16Array.of(100, 150),
        );
        return speech();
      }
      expect(body).toMatchObject({
        model: 'configured/summary-model',
        response_format: { type: 'json_schema', json_schema: { strict: true } },
        provider: { data_collection: 'deny', require_parameters: true },
      });
      expect(body.messages[1]).toEqual({ role: 'user', content: transcript });
      expect(body.input_audio).toBeUndefined();
      return completedSummary();
    };
    const transcribe = createReceptionTranscriber({
      apiKey: 'test-key',
      directory,
      summaryModel: 'configured/summary-model',
      fetch: provider as typeof globalThis.fetch,
    });
    expect(await transcribe(callId.toUpperCase())).toEqual({
      call_id: callId,
      transcript,
      ...output,
      truncated: true,
      source: 'openrouter',
    });
    expect(routes).toEqual([
      'https://openrouter.ai/api/v1/audio/transcriptions',
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
  });
});

test('skips missing, unfinished, opted-out, and malformed recordings before provider access', async () => {
  await fixture(async (directory, callId) => {
    let attempts = 0;
    const transcribe = createReceptionTranscriber({
      apiKey: 'test-key',
      directory,
      fetch: (async () => {
        attempts++;
        return speech();
      }) as unknown as typeof globalThis.fetch,
    });
    await expect(transcribe('../untrusted')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(transcribe(callId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await writeFile(path.join(directory, `${callId}.wav`), stereoAudio());
    for (const status of ['capturing', 'declined']) {
      await setStatus(directory, callId, status);
      await expect(transcribe(callId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await setStatus(directory, callId, 'recorded');
    await writeFile(path.join(directory, `${callId}.wav`), Buffer.alloc(48));
    await expect(transcribe(callId)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(attempts).toBe(0);
  });
});

test('shares in-flight work and withholds results when an opt-out arrives during processing', async () => {
  await fixture(async (directory, callId) => {
    await setStatus(directory, callId, 'recorded');
    await writeFile(path.join(directory, `${callId}.wav`), stereoAudio());
    let attempts = 0;
    const transcribe = createReceptionTranscriber({
      apiKey: 'test-key',
      directory,
      fetch: (async () => {
        attempts++;
        await setStatus(directory, callId, 'declined');
        return speech();
      }) as unknown as typeof globalThis.fetch,
    });
    const first = transcribe(callId);
    const second = transcribe(callId.toUpperCase());
    expect(first).toBe(second);
    await expect(first).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(attempts).toBe(1);
  });
});

test('sanitizes provider failures and releases the pending slot for a later attempt', async () => {
  await fixture(async (directory, callId) => {
    await setStatus(directory, callId, 'recorded');
    await writeFile(
      path.join(directory, `${callId}.wav`),
      encodeWav({ sampleRate, samples: Int16Array.of(400) }),
    );
    let attempts = 0;
    const transcribe = createReceptionTranscriber({
      apiKey: 'test-key',
      directory,
      fetch: (async (url: string | URL | Request) => {
        attempts++;
        if (attempts === 1) return new Response('Sensitive provider failure details', { status: 503 });
        if (String(url).endsWith('/audio/transcriptions')) return speech();
        if (attempts === 3) return Response.json({ choices: [] });
        return completedSummary();
      }) as unknown as typeof globalThis.fetch,
    });
    const safeError = {
      code: 'TEMPORARILY_UNAVAILABLE',
      message: 'Reception transcription could not be completed.',
    };
    await expect(transcribe(callId)).rejects.toMatchObject(safeError);
    await expect(transcribe(callId)).rejects.toMatchObject(safeError);
    await expect(transcribe(callId)).resolves.toMatchObject({ ...output, transcript });
    expect(attempts).toBe(5);
  });
});
