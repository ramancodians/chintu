import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express, { Router, type Request } from 'express';
import { AUDIO_ROOT } from '../audio-maker/config';

export const RECEPTION_RECORDING_ROUTE = '/api/calls/reception-recording';
const NOTICE_NAME = 'recording-notice-hi-kn-v1.wav';
const callIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const optOutDigit = '2';
const sampleRate = 8000;
const maxFrames = sampleRate * 60 * 10;

type Status =
  | 'notice_pending'
  | 'notice_unavailable'
  | 'ready'
  | 'disconnected_before_recording'
  | 'capturing'
  | 'recorded'
  | 'no_audio'
  | 'declined'
  | 'failed';

interface RecordingState {
  callId: string;
  status: Status;
  createdAt: string;
  updatedAt: string;
  greetedByIvr?: boolean;
  durationMs?: number;
  truncated?: boolean;
}

export interface ReceptionStreamRecorder {
  appendCaller(audio: Uint8Array, timestampMs?: number): void;
  appendAssistant(audio: Uint8Array): void;
  clearAssistant(): void;
  finish(): Promise<void>;
  decline(): Promise<void>;
}

interface Options {
  publicBaseUrl: string;
  env?: NodeJS.ProcessEnv;
  directory?: string;
  noticeFile?: string;
  now?: () => number;
}

interface AudioChunk {
  frame: number;
  audio: Uint8Array;
}

function decodeMuLaw(byte: number): number {
  const encoded = ~byte & 0xff;
  const magnitude = (((encoded & 0x0f) << 3) + 0x84) << ((encoded & 0x70) >> 4);
  return encoded & 0x80 ? 0x84 - magnitude : magnitude - 0x84;
}

function stereoWav(caller: AudioChunk[], assistant: AudioChunk[], frames: number): Buffer {
  const dataBytes = frames * 4;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM16
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  [caller, assistant].forEach((chunks, channel) => {
    for (const { frame, audio } of chunks) {
      const length = Math.min(audio.length, frames - frame);
      for (let index = 0; index < length; index += 1) {
        wav.writeInt16LE(decodeMuLaw(audio[index]!), 44 + (frame + index) * 4 + channel * 2);
      }
    }
  });
  return wav;
}

async function writePrivate(file: string, content: string | Buffer) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

const timestamp = () => new Date().toISOString();

export function createReceptionRecording({
  publicBaseUrl,
  env = process.env,
  directory = path.resolve(import.meta.dir, '../../data/reception-recordings'),
  noticeFile = path.join(AUDIO_ROOT, 'chintu-reception', 'clips', NOTICE_NAME),
  now = () => performance.now(),
}: Options) {
  const authToken = env.PLIVO_AUTH_TOKEN?.trim();
  if (env.CHINTU_RECORDING_ENABLED !== 'true' || !authToken) return;
  const origin = new URL(publicBaseUrl).origin;
  if (!origin.startsWith('https://')) return;

  const pending = new Map<string, Promise<unknown>>();

  async function serial<T>(callId: string, run: () => Promise<T>): Promise<T> {
    const result = Promise.resolve(pending.get(callId))
      .catch(() => undefined)
      .then(run);
    pending.set(callId, result);
    try {
      return await result;
    } finally {
      if (pending.get(callId) === result) pending.delete(callId);
    }
  }

  const statePath = (callId: string) => path.join(directory, `${callId}.json`);
  const audioPath = (callId: string) => path.join(directory, `${callId}.wav`);

  async function readState(callId: string): Promise<RecordingState | undefined> {
    try {
      return JSON.parse(await readFile(statePath(callId), 'utf8')) as RecordingState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async function saveState(state: RecordingState) {
    await writePrivate(statePath(state.callId), JSON.stringify(state));
  }

  async function noticeXml(rawId: string, greetedByIvr = false): Promise<string | undefined> {
    if (!callIdPattern.test(rawId)) return;
    const callId = rawId.toLowerCase();
    const ready = await serial(callId, async () => {
      const previous = await readState(callId);
      if (previous) return previous.status === 'notice_pending';
      const audio = await readFile(noticeFile).catch(() => undefined);
      const available =
        audio &&
        audio.length > 44 &&
        audio.toString('ascii', 0, 4) === 'RIFF' &&
        audio.toString('ascii', 8, 12) === 'WAVE';
      const time = timestamp();
      await saveState({
        callId,
        status: available ? 'notice_pending' : 'notice_unavailable',
        greetedByIvr,
        createdAt: time,
        updatedAt: time,
      });
      return available;
    });
    if (!ready) return;
    const action = `${origin}${RECEPTION_RECORDING_ROUTE}/continue/${callId}`;
    const notice = `${origin}/api/audio/chintu-reception/${NOTICE_NAME}`;
    return `<GetDigits action="${action}" method="POST" numDigits="1" timeout="2" retries="1" validDigits="${optOutDigit}" finishOnKey="none"><Play>${notice}</Play></GetDigits><Redirect method="POST">${action}</Redirect>`;
  }

  async function continueCall(rawId: string, digit: string): Promise<{ greetedByIvr: boolean } | undefined> {
    if (!callIdPattern.test(rawId)) return;
    const callId = rawId.toLowerCase();
    return serial(callId, async () => {
      const state = await readState(callId);
      if (!state) return;
      const canRecord = ['notice_pending', 'ready', 'capturing', 'recorded'].includes(state.status);
      // An opt-out wins if Plivo's continuation and keypad callbacks cross.
      if (digit && canRecord) {
        await rm(audioPath(callId), { force: true });
        await saveState({ ...state, status: 'declined', updatedAt: timestamp() });
      } else if (state.status === 'notice_pending') {
        await saveState({ ...state, status: 'ready', updatedAt: timestamp() });
      }
      return { greetedByIvr: state.greetedByIvr === true };
    });
  }

  async function hangup(rawId: string) {
    if (!callIdPattern.test(rawId)) return;
    const callId = rawId.toLowerCase();
    await serial(callId, async () => {
      const state = await readState(callId);
      if (state && (state.status === 'notice_pending' || state.status === 'ready')) {
        await saveState({ ...state, status: 'disconnected_before_recording', updatedAt: timestamp() });
      }
    });
  }

  async function open(rawId: string): Promise<ReceptionStreamRecorder | undefined> {
    if (!callIdPattern.test(rawId)) return;
    const callId = rawId.toLowerCase();
    const initial = await serial(callId, async () => {
      const state = await readState(callId);
      if (state?.status !== 'ready') return;
      await saveState({ ...state, status: 'capturing', updatedAt: timestamp() });
      return state;
    });
    if (!initial) return;

    const startedAt = now();
    const elapsedFrames = () =>
      Math.min(maxFrames, Math.max(0, Math.floor((now() - startedAt) * (sampleRate / 1000))));
    const caller: AudioChunk[] = [];
    const assistant: AudioChunk[] = [];
    let callerNext = 0;
    let assistantNext = 0;
    let callerClock: { providerMs: number; frame: number } | undefined;
    let stopped = false;
    let truncated = false;

    function append(channel: AudioChunk[], frame: number, audio: Uint8Array): number {
      if (stopped || audio.length === 0) return frame;
      const available = maxFrames - frame;
      if (audio.length > available) truncated = true;
      if (available <= 0) return maxFrames;
      const copy = Uint8Array.from(audio.subarray(0, available));
      channel.push({ frame, audio: copy });
      return frame + copy.length;
    }

    function discard() {
      caller.length = 0;
      assistant.length = 0;
    }

    return {
      appendCaller(audio, providerMs) {
        let frame = callerNext || elapsedFrames();
        if (typeof providerMs === 'number' && Number.isFinite(providerMs)) {
          callerClock ??= { providerMs, frame };
          const mapped =
            callerClock.frame + Math.round((providerMs - callerClock.providerMs) * (sampleRate / 1000));
          frame = Math.min(elapsedFrames() + sampleRate, Math.max(frame, mapped), maxFrames);
        }
        callerNext = append(caller, frame, audio);
      },
      appendAssistant(audio) {
        assistantNext = append(assistant, Math.max(assistantNext, elapsedFrames()), audio);
      },
      clearAssistant() {
        const playedFrames = elapsedFrames();
        while (assistant.length && assistant.at(-1)!.frame >= playedFrames) assistant.pop();
        const last = assistant.at(-1);
        if (last && last.frame + last.audio.length > playedFrames) {
          last.audio = last.audio.slice(0, playedFrames - last.frame);
        }
        assistantNext = playedFrames;
      },
      async decline() {
        stopped = true;
        discard();
        await serial(callId, async () => {
          await rm(audioPath(callId), { force: true });
          await saveState({ ...initial, status: 'declined', updatedAt: timestamp() });
        });
      },
      async finish() {
        if (stopped) return;
        stopped = true;
        const frames = elapsedFrames();
        try {
          await serial(callId, async () => {
            if ((await readState(callId))?.status !== 'capturing') return;
            const hasAudio =
              frames > 0 && [caller, assistant].some((track) => track.some(({ frame }) => frame < frames));
            try {
              if (hasAudio) await writePrivate(audioPath(callId), stereoWav(caller, assistant, frames));
              await saveState({
                ...initial,
                status: hasAudio ? 'recorded' : 'no_audio',
                durationMs: Math.floor((frames / sampleRate) * 1000),
                truncated,
                updatedAt: timestamp(),
              });
            } catch {
              await rm(audioPath(callId), { force: true });
              await saveState({ ...initial, status: 'failed', updatedAt: timestamp() });
            }
          });
        } finally {
          discard();
        }
      },
    };
  }

  return {
    noticeXml,
    continueCall,
    hangup,
    open,
    isAuthentic: (request: Request) => validPlivoPost(request, origin, authToken),
  };
}

type ReceptionRecording = NonNullable<ReturnType<typeof createReceptionRecording>>;

function validPlivoPost(req: Request, origin: string, authToken: string): boolean {
  const nonce = req.get('X-Plivo-Signature-V3-Nonce');
  if (!nonce || req.originalUrl.includes('?')) return false;
  const fields = Object.entries((req.body ?? {}) as Record<string, unknown>);
  if (fields.length === 0 || fields.some(([, value]) => typeof value !== 'string')) return false;
  const post = fields
    .sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0))
    .map(([name, value]) => `${name}${value}`)
    .join('');
  const expected = createHmac('sha256', authToken)
    .update(`${origin}${req.originalUrl}?${post}.${nonce}`)
    .digest();
  return [req.get('X-Plivo-Signature-V3'), req.get('X-Plivo-Signature-Ma-V3')].some((header) =>
    header?.split(',').some((signature) => {
      const received = Buffer.from(signature.trim(), 'base64');
      return received.length === expected.length && timingSafeEqual(received, expected);
    }),
  );
}

export function createReceptionRecordingRouter(
  recording: ReceptionRecording,
  replyXml: (callId: string, callerNumber: string, greetedByIvr: boolean) => string | Promise<string>,
): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));
  router.use((req, res, next) => {
    if (req.method === 'POST' && recording.isAuthentic(req)) next();
    else res.status(403).end();
  });
  router.post('/continue/:callId', async (req, res) => {
    const callId = String(req.params.callId).toLowerCase();
    if (!callIdPattern.test(callId) || String(req.body.CallUUID).toLowerCase() !== callId) {
      res.status(400).end();
      return;
    }
    const continuation = await recording.continueCall(callId, String(req.body.Digits ?? ''));
    if (!continuation) {
      res.status(404).end();
      return;
    }
    const body = await replyXml(callId, String(req.body.From ?? ''), continuation.greetedByIvr);
    res
      .set('Cache-Control', 'no-store')
      .type('application/xml')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`);
  });
  router.post('/hangup', async (req, res) => {
    const callId = String(req.body.CallUUID).toLowerCase();
    if (callIdPattern.test(callId)) await recording.hangup(callId);
    res.status(200).end();
  });
  return router;
}
