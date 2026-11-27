import { describe, expect, test } from 'bun:test';
import { cloudflareSafeStatus } from './cloudflare-safe-status';

function fakeRes() {
  const seen: number[] = [];
  const res: any = {
    status(code: number) {
      seen.push(code);
      return res;
    },
    sendStatus(code: number) {
      seen.push(code);
      return res;
    },
  };
  return { res, seen };
}

describe('cloudflareSafeStatus', () => {
  test('downgrades the statuses Cloudflare overrides to a 500 it passes through', () => {
    const { res, seen } = fakeRes();
    let called = false;
    cloudflareSafeStatus({} as any, res, () => {
      called = true;
    });
    res.status(502);
    res.status(504);
    res.sendStatus(502);
    expect(seen).toEqual([500, 500, 500]);
    expect(called).toBe(true);
  });

  test('leaves every other status alone', () => {
    const { res, seen } = fakeRes();
    cloudflareSafeStatus({} as any, res, () => {});
    res.status(200);
    res.status(400);
    res.status(404);
    res.status(500);
    res.status(503);
    expect(seen).toEqual([200, 400, 404, 500, 503]);
  });
});
