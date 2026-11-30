import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChintuLanguage } from '../../../shared/locales';
import { receptionFillers } from '../../config/reception-fillers';
import { AUDIO_ROOT, OUTPUT_SAMPLE_RATE } from '../audio-maker/config';
import { synthesizeReceptionSpeech } from '../audio-maker/tts';
import { encodeWav, parseWav } from '../audio-maker/wav';

/**
 * Filler agent: pre-generates "thinking" clips (receptionFillers) in Chintu's call voice once, caches them on
 * the persistent volume, and hands one out instantly when a reply is late. Calls never wait on filler TTS.
 */
const FILLER_ROOT = path.join(AUDIO_ROOT, 'chintu-reception', 'fillers');
type Kind = 'first' | 'still';
const clips = new Map<string, Int16Array[]>(); // `${language}:${kind}` -> loaded clips
const rotation = new Map<string, number>();
let warming: Promise<void> | undefined;

const clipFile = (language: string, text: string) =>
  path.join(FILLER_ROOT, `${language}-${createHash('sha256').update(text).digest('hex').slice(0, 16)}.wav`);

async function loadOrCreate(language: string, text: string): Promise<Int16Array | undefined> {
  const file = clipFile(language, text);
  try {
    return parseWav(await readFile(file)).samples;
  } catch {
    // Not cached yet.
  }
  try {
    const samples = await synthesizeReceptionSpeech(text, AbortSignal.timeout(30_000));
    if (!samples.length) return;
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, encodeWav({ sampleRate: OUTPUT_SAMPLE_RATE, samples }));
    await rename(temporary, file);
    return samples;
  } catch {
    console.warn('[chintu:fillers] clip_unavailable', language);
  }
}

/** Load cached clips and synthesize missing ones. Safe to call repeatedly; runs once per process. */
export function warmReceptionFillers(): Promise<void> {
  warming ??= (async () => {
    await mkdir(FILLER_ROOT, { recursive: true });
    for (const [language, sets] of Object.entries(receptionFillers)) {
      for (const kind of ['first', 'still'] as const) {
        const loaded: Int16Array[] = [];
        for (const text of sets![kind]) {
          const samples = await loadOrCreate(language, text);
          if (samples) loaded.push(samples);
        }
        if (loaded.length) clips.set(`${language}:${kind}`, loaded);
      }
    }
    console.info('[chintu:fillers] ready', clips.size);
  })().catch(() => {
    warming = undefined;
    console.warn('[chintu:fillers] warm_failed');
  });
  return warming;
}

/** Next filler for the language (rotating, never the same twice in a row); Hindi when untranslated. */
export function pickReceptionFiller(
  language: ChintuLanguage | undefined,
  kind: Kind,
): Int16Array | undefined {
  const key = clips.has(`${language}:${kind}`) ? `${language}:${kind}` : `hi:${kind}`;
  const set = clips.get(key);
  if (!set?.length) return;
  const index = ((rotation.get(key) ?? -1) + 1) % set.length;
  rotation.set(key, index);
  return set[index];
}
