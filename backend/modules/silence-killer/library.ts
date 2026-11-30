/**
 * The filler library: pre-generated, content-addressed Gemini TTS clips (same voice as the reception line), loaded
 * once into memory as 8 kHz G.711 μ-law so a filler starts with zero latency. Nothing here ever calls TTS.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { TTS_MODEL } from '../audio-maker/config';
import { parseWav, resample } from '../audio-maker/wav';
import { phonePcmToMuLaw } from '../calling/reception-live-audio';
import {
  FILLER_LIBRARY_DIR,
  fillerLines,
  fillerStyle,
  fillerVoice,
  type FillerCategory,
  type FillerLine,
  type FillerStage,
} from './config';

export interface FillerManifestEntry extends FillerLine {
  id: string;
  voice: string;
  style: string;
  model: string;
  durationMs: number;
}

export interface FillerClip extends FillerManifestEntry {
  /** 8 kHz μ-law, ready for Plivo `playAudio`. */
  audio: Buffer;
}

export interface FillerLibrary {
  clips: FillerClip[];
  byCategory(category: FillerCategory, stage?: FillerStage): FillerClip[];
}

export const MANIFEST_FILE = 'manifest.json';

/** Same id scheme as audio-maker clips: sha256(model, voice, style, text). */
export function fillerClipId(
  text: string,
  voice = fillerVoice,
  style = fillerStyle,
  model = TTS_MODEL,
): string {
  return createHash('sha256').update(`${model}\n${voice}\n${style}\n${text}`).digest('hex').slice(0, 24);
}

export function plannedFillers(): Array<FillerLine & { id: string }> {
  return fillerLines.map((line) => ({ ...line, id: fillerClipId(line.text) }));
}

export function createFillerLibrary(clips: FillerClip[]): FillerLibrary {
  return {
    clips,
    byCategory(category, stage) {
      return clips.filter((c) => c.category === category && (!stage || c.stage === stage));
    },
  };
}

/** Reads the manifest + WAVs from disk. Missing or unreadable clips are skipped (the controller then stays quiet). */
export function loadFillerLibrary(dir = FILLER_LIBRARY_DIR): FillerLibrary {
  const manifestPath = path.join(dir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) return createFillerLibrary([]);
  let entries: FillerManifestEntry[];
  try {
    entries = JSON.parse(readFileSync(manifestPath, 'utf8')) as FillerManifestEntry[];
  } catch {
    return createFillerLibrary([]);
  }
  const wanted = new Set(plannedFillers().map((f) => f.id));
  const clips: FillerClip[] = [];
  for (const entry of entries) {
    if (!wanted.has(entry.id) || !/^[a-f\d]{24}$/.test(entry.id)) continue;
    try {
      let pcm = parseWav(readFileSync(path.join(dir, `${entry.id}.wav`)));
      if (pcm.sampleRate !== 8_000) pcm = resample(pcm, 8_000);
      const audio = phonePcmToMuLaw(pcm.samples);
      if (audio.length) clips.push({ ...entry, audio, durationMs: Math.round(audio.length / 8) });
    } catch {
      // A broken clip is skipped, never played.
    }
  }
  return createFillerLibrary(clips);
}

let shared: FillerLibrary | undefined;

/** The boot-time in-memory cache, shared by every call. */
export function getFillerLibrary(): FillerLibrary {
  if (!shared) {
    shared = loadFillerLibrary();
    console.info('[silence-killer] library_loaded', JSON.stringify({ clips: shared.clips.length }));
  }
  return shared;
}
