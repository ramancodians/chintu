import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open as openFile, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express, { Router, type Request } from 'express';
import { chintuLanguage, chintuLanguages, type ChintuLanguage } from '../../../shared/locales';
import { AUDIO_ROOT } from '../audio-maker/config';

export const RECEPTION_RECORDING_ROUTE = '/api/calls/reception-recording';
const NOTICE_NAME = 'recording-notice-hi-kn-v1.wav';
const receptionNoticeAssetName = (locale: ChintuLanguage) => `recording-notice-${locale}-v1.wav`;
const noticeNames = new Set([NOTICE_NAME, ...chintuLanguages.map(receptionNoticeAssetName)]);
const callIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const optOutDigit = '2';
const sampleRate = 8000;
const maxFrames = sampleRate * 60 * 10;
const RECEPTION_RECORDING_ROOT = path.resolve(import.meta.dir, '../../data/reception-recordings');
export const BUSINESS_RECEPTION_RECORDING_ROOT = path.join(RECEPTION_RECORDING_ROOT, 'businesses');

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
  noticeName?: string;
  durationMs?: number;
  truncated?: boolean;
}

async function readRecordingState(directory: string, callId: string): Promise<RecordingState | undefined> {
  try {
    return JSON.parse(await readFile(path.join(directory, `${callId}.json`), 'utf8')) as RecordingState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return;
  }
}

export async function readReceptionRecordingStatus(rawId: string) {
  if (!callIdPattern.test(rawId)) return;
  const state = await readRecordingState(RECEPTION_RECORDING_ROOT, rawId.toLowerCase());
  if (state) {
    const { status, createdAt, updatedAt, durationMs, greetedByIvr } = state;
    return { status, createdAt, updatedAt, durationMs, greetedByIvr };
  }
}

/** Read finalized private audio only when the recorder still considers it eligible. */
export async function readFinalizedReceptionRecording(rawId: string, directory = RECEPTION_RECORDING_ROOT) {
  if (!callIdPattern.test(rawId)) return;
  const callId = rawId.toLowerCase();
  try {
    const state = await readRecordingState(directory, callId);
    if (state?.status !== 'recorded' || state.callId !== callId) return;
    const file = path.join(directory, `${callId}.wav`);
    const original = await lstat(file);
    if (!original.isFile() || original.size <= 44 || original.size > 44 + maxFrames * 4) return;
    const isSameFile = (current: typeof original) =>
      current.isFile() &&
      current.ino === original.ino &&
      current.dev === original.dev &&
      current.size === original.size &&
      current.mtimeMs === original.mtimeMs;
    const handle = await openFile(file, 'r');
    let wav: Buffer;
    try {
      if (!isSameFile(await handle.stat())) return;
      wav = await handle.readFile();
    } finally {
      await handle.close();
    }
    const isCurrent = async () => {
      try {
        const latest = await readRecordingState(directory, callId);
        return (
          latest?.status === 'recorded' &&
          latest.callId === callId &&
          latest.updatedAt === state.updatedAt &&
          isSameFile(await lstat(file))
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return false;
      }
    };
    if (wav.length !== original.size || !(await isCurrent())) return;
    return { wav, truncated: state.truncated === true, isCurrent };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return;
  }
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
  directory = RECEPTION_RECORDING_ROOT,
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
  const removeRecordingMedia = (callId: string) =>
    Promise.all([
      rm(audioPath(callId), { force: true }),
      rm(path.join(directory, `${callId}.transcript.json`), { force: true }),
    ]);

  const readState = (callId: string) => readRecordingState(directory, callId);

  async function saveState(state: RecordingState) {
    await writePrivate(statePath(state.callId), JSON.stringify(state));
  }

  async function noticeAvailable(name: string) {
    if (!noticeNames.has(name)) return false;
    const file = name === NOTICE_NAME ? noticeFile : path.join(path.dirname(noticeFile), name);
    try {
      const handle = await openFile(file, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size <= 44) return false;
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        return (
          bytesRead === header.length &&
          header.toString('ascii', 0, 4) === 'RIFF' &&
          header.toString('ascii', 8, 12) === 'WAVE'
        );
      } finally {
        await handle.close();
      }
    } catch {
      return false;
    }
  }

  async function noticeXml(
    rawId: string,
    greetedByIvr = false,
    preferredLocale?: ChintuLanguage,
  ): Promise<string | undefined> {
    if (!callIdPattern.test(rawId)) return;
    const callId = rawId.toLowerCase();
    const noticeName = await serial(callId, async () => {
      const previous = await readState(callId);
      if (previous) {
        if (previous.status !== 'notice_pending') return;
        const pinned = previous.noticeName ?? NOTICE_NAME;
        if (await noticeAvailable(pinned)) return pinned;
        await saveState({ ...previous, status: 'notice_unavailable', updatedAt: timestamp() });
        return;
      }
      const locale = chintuLanguage(preferredLocale);
      const localized = locale && receptionNoticeAssetName(locale);
      let chosen: string | undefined;
      if (localized && (await noticeAvailable(localized))) chosen = localized;
      else if ((!locale || locale === 'hi' || locale === 'kn') && (await noticeAvailable(NOTICE_NAME))) {
        chosen = NOTICE_NAME;
      }
      const time = timestamp();
      await saveState({
        callId,
        status: chosen ? 'notice_pending' : 'notice_unavailable',
        greetedByIvr,
        noticeName: chosen,
        createdAt: time,
        updatedAt: time,
      });
      return chosen;
    });
    if (!noticeName) return;
    const action = `${origin}${RECEPTION_RECORDING_ROUTE}/continue/${callId}`;
    const notice = `${origin}/api/audio/chintu-reception/${noticeName}`;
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
        await saveState({ ...state, status: 'declined', updatedAt: timestamp() });
        await removeRecordingMedia(callId);
      } else if (state.status === 'notice_pending') {
        const available = await noticeAvailable(state.noticeName ?? NOTICE_NAME);
        await saveState({
          ...state,
          status: available ? 'ready' : 'notice_unavailable',
          updatedAt: timestamp(),
        });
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

  async function open(rawId: string, explicitConsent = false): Promise<ReceptionStreamRecorder | undefined> {
    if (!callIdPattern.test(rawId)) return;
    const callId = rawId.toLowerCase();
    const initial = await serial(callId, async () => {
      const prior = await readState(callId);
      if (explicitConsent ? prior !== undefined : prior?.status !== 'ready') return;
      const time = timestamp();
      const state = prior ?? { callId, status: 'ready' as const, createdAt: time, updatedAt: time };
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
          await saveState({ ...initial, status: 'declined', updatedAt: timestamp() });
          await removeRecordingMedia(callId);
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
    // Only the business call control plane may authorize this on its private recording directory.
    openAfterConsent: (recordingId: string) => open(recordingId, true),
    isAuthentic: (request: Request) => validPlivoPost(request, origin, authToken),
  };
}

type ReceptionRecording = NonNullable<ReturnType<typeof createReceptionRecording>>;

export function validPlivoPost(req: Request, origin: string, authToken: string): boolean {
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
