import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizePlivoCallerNumber } from '../../lib/phone';

const PLIVO_CALL_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const RECEPTION_HISTORY_ROOT = path.resolve(import.meta.dir, '../../data/reception-history');

function historyPath(directory: string, number: string) {
  const key = createHash('sha256').update(number).digest('hex');
  return path.join(directory, `${key}.json`);
}

async function readCalls(file: string): Promise<string[]> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as string[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}

export async function readReceptionCalls(from: string) {
  const number = normalizePlivoCallerNumber(from);
  if (!number) return [];
  return readCalls(historyPath(RECEPTION_HISTORY_ROOT, number));
}

interface ReceptionVisit {
  ordinal: number;
  firstSeen: boolean;
  callerSuffix: string;
}

/** Each caller has an ordered history on the reception app's persistent volume. */
export function createReceptionHistory(
  directory = RECEPTION_HISTORY_ROOT,
) {
  // Chintu runs one reception app instance. Different numbers can be written in parallel.
  const pending = new Map<string, Promise<ReceptionVisit>>();

  async function register(file: string, callId: string, callerSuffix: string): Promise<ReceptionVisit> {
    const calls = await readCalls(file);
    const position = calls.indexOf(callId);
    if (position >= 0) return { ordinal: position + 1, firstSeen: false, callerSuffix };

    calls.push(callId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(calls), { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return { ordinal: calls.length, firstSeen: true, callerSuffix };
  }

  return async function recordReceptionCall(from: string, callUuid: string): Promise<ReceptionVisit | null> {
    const number = normalizePlivoCallerNumber(from);
    if (!number || !PLIVO_CALL_UUID.test(callUuid)) return null;

    const file = historyPath(directory, number);
    const previous = pending.get(file);
    const result = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() =>
      register(file, callUuid.toLowerCase(), number.slice(-4)),
    );
    pending.set(file, result);
    try {
      return await result;
    } finally {
      if (pending.get(file) === result) pending.delete(file);
    }
  };
}

export const recordReceptionCall = createReceptionHistory();
