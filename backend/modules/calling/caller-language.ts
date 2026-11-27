import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizePhone } from '../../lib/phone';
import { plivoConfig } from './providers/plivo-numbers';

const DEFAULT_LANGUAGE = 'en';
const COUNTRY_DEFAULTS: Readonly<Record<string, string>> = {
  BR: 'pt',
  DE: 'de',
  ES: 'es',
  FR: 'fr',
  IN: 'hi',
  IT: 'it',
  JP: 'ja',
  MX: 'es',
};

interface Options {
  directory?: string;
  env?: NodeJS.ProcessEnv;
  fetchLookup?: (url: string, init: RequestInit) => Promise<Response>;
}

function internationalCallerNumber(input: string): string | null {
  const value = input.trim();
  // Plivo supplies international caller IDs with or without a leading plus.
  const parsed = normalizePhone(value.startsWith('+') || value.startsWith('00') ? value : `+${value}`, null);
  return parsed && !parsed.ext ? parsed.e164 : null;
}

function fileKey(number: string): string {
  return createHash('sha256').update(number).digest('hex');
}

async function readLanguage(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeLanguage(file: string, language: string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, language, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function claimLookup(file: string): Promise<boolean> {
  try {
    // Reserve the one attempt before contacting Plivo. A crash or timeout cannot trigger a retry.
    const handle = await open(file, 'wx', 0o600);
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function lookupLanguage(
  number: string,
  config: ReturnType<typeof plivoConfig>,
  request: NonNullable<Options['fetchLookup']>,
) {
  try {
    const authorization = `Basic ${Buffer.from(`${config.authId}:${config.authToken}`).toString('base64')}`;
    const response = await request(`https://lookup.plivo.com/v1/Number/${number}`, {
      headers: { Authorization: authorization, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(4_000),
    });
    if (response.ok) {
      const body = (await response.json()) as { country?: { iso2?: unknown } };
      const country = body?.country?.iso2;
      if (typeof country === 'string' && /^[a-z]{2}$/i.test(country)) {
        return COUNTRY_DEFAULTS[country.toUpperCase()] ?? DEFAULT_LANGUAGE;
      }
    }
  } catch {
    // Ambiguous transport errors may already have incurred a charge. Keep the default instead of retrying.
  }
  return DEFAULT_LANGUAGE;
}

/** Store one initial country-based language default or an explicit preference for each international caller. */
export function createCallerLanguageStore({
  directory = path.resolve(import.meta.dir, '../../data/caller-language'),
  env = process.env,
  fetchLookup = (...args) => fetch(...args),
}: Options = {}) {
  const pending = new Map<string, Promise<string>>();
  const lookupFile = (key: string) => path.join(directory, `${key}.lookup`);
  const preferenceFile = (key: string) => path.join(directory, `${key}.preferred`);

  async function resolve(number: string, key: string): Promise<string> {
    const preference = preferenceFile(key);
    const preferred = await readLanguage(preference);
    if (preferred !== null) return preferred;

    const record = lookupFile(key);
    const stored = await readLanguage(record);
    if (stored !== null) return (await readLanguage(preference)) ?? (stored || DEFAULT_LANGUAGE);
    if (!env.PLIVO_AUTH_ID?.trim() || !env.PLIVO_AUTH_TOKEN?.trim()) return DEFAULT_LANGUAGE;

    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await claimLookup(record))) {
      const cached = await readLanguage(record);
      return (await readLanguage(preference)) ?? (cached || DEFAULT_LANGUAGE);
    }

    const preferredBeforeLookup = await readLanguage(preference);
    if (preferredBeforeLookup !== null) return preferredBeforeLookup;
    const language = await lookupLanguage(number, plivoConfig(env), fetchLookup);
    await writeLanguage(record, language);
    return (await readLanguage(preference)) ?? language;
  }

  async function resolveCallerLanguage(callerNumber: string): Promise<string> {
    const number = internationalCallerNumber(callerNumber);
    if (!number) return DEFAULT_LANGUAGE;
    const key = fileKey(number);
    const existing = pending.get(key);
    if (existing) return existing;
    const result = resolve(number, key).finally(() => pending.delete(key));
    pending.set(key, result);
    return result;
  }

  async function setCallerLanguage(callerNumber: string, language: string): Promise<string> {
    const number = internationalCallerNumber(callerNumber);
    if (!number) throw new Error('A valid international caller number is required.');
    const canonicalLanguage = new Intl.Locale(language).toString();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeLanguage(preferenceFile(fileKey(number)), canonicalLanguage);
    return canonicalLanguage;
  }

  return { resolveCallerLanguage, setCallerLanguage };
}

export const { resolveCallerLanguage, setCallerLanguage } = createCallerLanguageStore();
