/**
 * File store for call audio: backend/data/call-audio/<businessId>/
 *   clips/<id>.wav    8 kHz WAV served to the telephony provider
 *   clips.json        clip index (metadata)
 *   ivr.json          the live IVR menu and the latest draft
 * Business ids and clip ids are validated before they touch a path.
 */
import { cacheKeys, del as cacheDel } from '../../lib/cache';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AUDIO_ROOT } from './config';

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface ClipRecord {
  id: string;
  label: string;
  text: string;
  voice: string;
  style: string | null;
  durationMs: number;
  bytes: number;
  costUsd: number | null;
  createdAt: string;
}

export interface IvrOption {
  digit: string;
  label: string;
  clipId: string;
}

export interface IvrMenu {
  greetingClipId: string;
  options: IvrOption[];
  /** Played when no digit or an unknown digit is pressed. */
  fallbackClipId: string | null;
  /** Played before hanging up after an option. */
  goodbyeClipId: string | null;
  updatedAt: string;
}

export interface IvrState {
  live: IvrMenu | null;
  draft: IvrMenu | null;
}

function dirFor(businessId: string): string {
  if (!SAFE_ID.test(businessId)) throw new Error('Invalid business id');
  return path.join(AUDIO_ROOT, businessId);
}

export function isSafeId(id: string): boolean {
  return SAFE_ID.test(id);
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, file);
}

export const audioStore = {
  async listClips(businessId: string): Promise<ClipRecord[]> {
    return readJson<ClipRecord[]>(path.join(dirFor(businessId), 'clips.json'), []);
  },

  async getClip(businessId: string, id: string): Promise<ClipRecord | null> {
    if (!isSafeId(id)) return null;
    return (await this.listClips(businessId)).find((c) => c.id === id) ?? null;
  },

  async saveClip(businessId: string, record: ClipRecord, wav: Buffer): Promise<void> {
    if (!isSafeId(record.id)) throw new Error('Invalid clip id');
    const dir = dirFor(businessId);
    await mkdir(path.join(dir, 'clips'), { recursive: true });
    await writeFile(path.join(dir, 'clips', `${record.id}.wav`), wav);
    const clips = (await this.listClips(businessId)).filter((c) => c.id !== record.id);
    clips.push(record);
    await writeJson(path.join(dir, 'clips.json'), clips);
  },

  async deleteClip(businessId: string, id: string): Promise<boolean> {
    if (!isSafeId(id)) return false;
    const dir = dirFor(businessId);
    const clips = await this.listClips(businessId);
    const next = clips.filter((c) => c.id !== id);
    if (next.length === clips.length) return false;
    await writeJson(path.join(dir, 'clips.json'), next);
    await rm(path.join(dir, 'clips', `${id}.wav`), { force: true });
    return true;
  },

  async readWav(businessId: string, id: string): Promise<Buffer | null> {
    if (!isSafeId(id)) return null;
    try {
      return await readFile(path.join(dirFor(businessId), 'clips', `${id}.wav`));
    } catch {
      return null;
    }
  },

  async getIvr(businessId: string): Promise<IvrState> {
    return readJson<IvrState>(path.join(dirFor(businessId), 'ivr.json'), { live: null, draft: null });
  },

  async saveIvr(businessId: string, state: IvrState): Promise<void> {
    await writeJson(path.join(dirFor(businessId), 'ivr.json'), state);
    await cacheDel(cacheKeys.liveIvr(businessId));
  },
};
