import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createReceptionHistory } from './reception-history';

test('counts calls per normalized caller and deduplicates concurrent and later callbacks', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chintu-reception-'));
  try {
    const record = createReceptionHistory(directory);
    const firstCall = randomUUID();
    const secondCall = randomUUID();
    const [first, retry, second] = await Promise.all([
      record('+91 98765 43210', firstCall),
      record('919876543210', firstCall.toUpperCase()),
      record('00919876543210', secondCall),
    ]);
    expect(first).toEqual({ ordinal: 1, firstSeen: true, callerSuffix: '3210' });
    expect(retry).toEqual({ ordinal: 1, firstSeen: false, callerSuffix: '3210' });
    expect(second).toEqual({ ordinal: 2, firstSeen: true, callerSuffix: '3210' });

    const afterRestart = createReceptionHistory(directory);
    expect(await afterRestart('919876543210', randomUUID())).toEqual({
      ordinal: 3,
      firstSeen: true,
      callerSuffix: '3210',
    });
    expect(await afterRestart('919876543210', secondCall)).toEqual({
      ordinal: 2,
      firstSeen: false,
      callerSuffix: '3210',
    });
    expect(await afterRestart('919876543211', randomUUID())).toEqual({
      ordinal: 1,
      firstSeen: true,
      callerSuffix: '3211',
    });
    expect(await afterRestart('anonymous', randomUUID())).toBeNull();
    expect(await afterRestart('919876543210', 'missing-valid-call-id')).toBeNull();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
