import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCallerLanguageStore } from './caller-language';

const env = { PLIVO_AUTH_ID: 'fixture-id', PLIVO_AUTH_TOKEN: 'fixture-token' };
const number = '+919876543210';
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'chintu-caller-language-'));
});

afterEach(async () => {
  for (const entry of await readdir(directory)) await unlink(path.join(directory, entry));
  await rmdir(directory);
});

test('looks up normalized variants once and persists the inferred language', async () => {
  const fetchLookup = mock(async (_url: string, _init: RequestInit) =>
    Response.json({ country: { iso2: 'IN' } }),
  );
  const store = createCallerLanguageStore({ directory, env, fetchLookup });

  expect(
    await Promise.all([
      store.resolveCallerLanguage('+91 98765-43210'),
      store.resolveCallerLanguage('919876543210'),
      store.resolveCallerLanguage('0091 98765 43210'),
    ]),
  ).toEqual(['hi', 'hi', 'hi']);
  const reopened = createCallerLanguageStore({ directory, env, fetchLookup });
  expect(await reopened.resolveCallerLanguage(number)).toBe('hi');
  expect(fetchLookup).toHaveBeenCalledTimes(1);
  expect(fetchLookup).toHaveBeenCalledWith(
    `https://lookup.plivo.com/v1/Number/${number}`,
    expect.objectContaining({
      headers: {
        Authorization: `Basic ${Buffer.from('fixture-id:fixture-token').toString('base64')}`,
        Accept: 'application/json',
      },
    }),
  );
});

test('concurrent stores share a single lookup claim', async () => {
  const fetchLookup = mock(async () => Response.json({ country: { iso2: 'IN' } }));
  const first = createCallerLanguageStore({ directory, env, fetchLookup });
  const second = createCallerLanguageStore({ directory, env, fetchLookup });

  await Promise.all([first.resolveCallerLanguage(number), second.resolveCallerLanguage(number)]);
  expect(fetchLookup).toHaveBeenCalledTimes(1);
  expect(await first.resolveCallerLanguage(number)).toBe('hi');
  expect(await second.resolveCallerLanguage(number)).toBe('hi');
});

test('a caller choice wins over an in-flight lookup and is retained until changed', async () => {
  const lookupStarted = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const fetchLookup = mock(() => {
    lookupStarted.resolve();
    return response.promise;
  });
  const store = createCallerLanguageStore({ directory, env, fetchLookup });
  const pending = store.resolveCallerLanguage(number);
  await lookupStarted.promise;
  expect(await store.setCallerLanguage('+91 98765 43210', 'ta-in')).toBe('ta-IN');
  response.resolve(Response.json({ country: { iso2: 'IN' } }));
  expect(await pending).toBe('ta-IN');

  const reopened = createCallerLanguageStore({ directory, env, fetchLookup });
  expect(await reopened.resolveCallerLanguage(number)).toBe('ta-IN');
  await reopened.setCallerLanguage(number, 'kn');
  expect(await store.resolveCallerLanguage(number)).toBe('kn');
  expect(fetchLookup).toHaveBeenCalledTimes(1);
});

test('does not retry a failed request or look up a caller with a saved preference', async () => {
  const fetchLookup = mock(async () => {
    throw new Error('network timed out');
  });
  const store = createCallerLanguageStore({ directory, env, fetchLookup });
  expect(await store.resolveCallerLanguage(number)).toBe('en');
  const reopened = createCallerLanguageStore({ directory, env, fetchLookup });
  expect(await reopened.resolveCallerLanguage(number)).toBe('en');
  const other = '+33123456789';
  await reopened.setCallerLanguage(other, 'fr');
  expect(await reopened.resolveCallerLanguage(other)).toBe('fr');
  expect(fetchLookup).toHaveBeenCalledTimes(1);
});

test('skips lookup for anonymous callers and when credentials are missing', async () => {
  const fetchLookup = mock(async () => Response.json({ country: { iso2: 'IN' } }));
  const store = createCallerLanguageStore({ directory, env: {}, fetchLookup });
  expect(await store.resolveCallerLanguage(number)).toBe('en');
  const configured = createCallerLanguageStore({ directory, env, fetchLookup });
  expect(await configured.resolveCallerLanguage('anonymous')).toBe('en');
  expect(fetchLookup).not.toHaveBeenCalled();
  expect(await configured.resolveCallerLanguage(number)).toBe('hi');
  expect(fetchLookup).toHaveBeenCalledTimes(1);
});
