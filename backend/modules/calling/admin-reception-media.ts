import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { openRouterApiKey } from '../ai/openrouter-client';
import { readFinalizedReceptionRecording } from './reception-recording';
import { createReceptionTranscriber } from './reception-transcription';

const transcriptRoot = path.resolve(import.meta.dir, '../../data/reception-recordings');
export const receptionRecordingId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const transcriptShape = z.object({
  transcript: z.string().max(12_000).nullable(),
  summary: z.string().max(2_500).nullable(),
  source: z.enum(['openrouter', 'local-sample']),
  truncated: z.boolean(),
});
const storedShape = transcriptShape.extend({ fingerprint: z.string() });
type AdminTranscript = z.infer<typeof transcriptShape>;

function transcriptPath(callId: string) {
  if (!receptionRecordingId.test(callId)) throw new Error('Invalid call ID.');
  return path.join(transcriptRoot, callId.toLowerCase() + '.transcript.json');
}

function fingerprint(wav: Buffer) {
  return createHash('sha256').update(wav).digest('hex');
}

async function readAdminReceptionTranscript(callId: string, wav: Buffer) {
  try {
    const file = transcriptPath(callId);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 100_000) return null;
    const stored = storedShape.parse(JSON.parse(await readFile(file, 'utf8')));
    if (stored.fingerprint !== fingerprint(wav)) return null;
    return transcriptShape.parse(stored);
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof z.ZodError ||
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    )
      return null;
    throw error;
  }
}

export async function saveAdminReceptionTranscript(callId: string, wav: Buffer, transcript: AdminTranscript) {
  const file = transcriptPath(callId);
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(
      temporary,
      JSON.stringify({ ...transcriptShape.parse(transcript), fingerprint: fingerprint(wav) }),
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function createAdminReceptionMedia() {
  const apiKey = openRouterApiKey();
  const transcribe = apiKey ? createReceptionTranscriber({ apiKey }) : null;
  const inProgress = new Map<string, Promise<AdminTranscript | null>>();

  async function read(callId: string) {
    const recording = await readFinalizedReceptionRecording(callId);
    if (!recording) return null;
    const transcript = await readAdminReceptionTranscript(callId, recording.wav);
    if (!(await recording.isCurrent())) return null;
    return { recording, transcript };
  }

  async function transcribeRecording(callId: string) {
    const media = await read(callId);
    if (!media || !transcribe) return null;
    if (media.transcript) return media.transcript;
    const result = transcriptShape.parse(await transcribe(callId));
    if (!(await media.recording.isCurrent())) return null;
    await saveAdminReceptionTranscript(callId, media.recording.wav, result);
    if (!(await media.recording.isCurrent())) {
      await rm(transcriptPath(callId), { force: true });
      return null;
    }
    return result;
  }

  function generate(callId: string) {
    const key = callId.toLowerCase();
    const existing = inProgress.get(key);
    if (existing) return existing;
    const task = transcribeRecording(callId).finally(() => inProgress.delete(key));
    inProgress.set(key, task);
    return task;
  }

  return { read, generate, canTranscribe: Boolean(transcribe) };
}
