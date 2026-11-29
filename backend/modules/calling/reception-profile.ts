import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizePlivoCallerNumber } from '../../lib/phone';

export type DetailsFormStatus = 'queued' | 'sent' | 'unavailable' | 'unknown';

export interface ReceptionProfile {
  intakeId: string;
  name?: string;
  location?: string;
  handoff?: { status: DetailsFormStatus | 'claimed' | 'declined'; callId: string; recordedAt: string };
}

export function createReceptionProfileStore(
  directory = path.resolve(import.meta.dir, '../../data/reception-history/profiles'),
) {
  const pending = new Map<string, Promise<ReceptionProfile>>();

  function fileFor(callerNumber: string) {
    const number = normalizePlivoCallerNumber(callerNumber);
    if (!number) throw new Error('A valid international caller number is required.');
    return path.join(directory, `${createHash('sha256').update(number).digest('hex')}.json`);
  }

  async function read(file: string): Promise<ReceptionProfile | undefined> {
    try {
      const profile = JSON.parse(await readFile(file, 'utf8')) as ReceptionProfile;
      if (typeof profile?.intakeId !== 'string') throw new Error('Invalid reception profile.');
      return profile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  return {
    get: (callerNumber: string) => read(fileFor(callerNumber)),
    async update(callerNumber: string, edit: (profile: ReceptionProfile) => ReceptionProfile) {
      const file = fileFor(callerNumber);
      const result = (pending.get(file)?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
        const previous = await read(file);
        const next = edit(previous ?? { intakeId: randomUUID() });
        if (previous === next) return next;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
          await rename(temporary, file);
        } finally {
          await rm(temporary, { force: true });
        }
        return next;
      });
      pending.set(file, result);
      try {
        return await result;
      } finally {
        if (pending.get(file) === result) pending.delete(file);
      }
    },
  };
}

export const receptionProfiles = createReceptionProfileStore();
