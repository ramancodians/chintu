import { describe, expect, test } from 'bun:test';
import { defaultProviderName } from './index';

const keys = { PLIVO_AUTH_ID: 'id', PLIVO_AUTH_TOKEN: 'token' };

describe('defaultProviderName', () => {
  test('mock without Plivo credentials', () => {
    expect(
      defaultProviderName({ NODE_ENV: 'production', D10_MCP_ENABLED: 'true', APP_URL: 'https://x.test' }),
    ).toBe('mock');
  });
  test('plivo with credentials and a public HTTPS base', () => {
    expect(defaultProviderName({ ...keys, D10_MCP_BASE_URL: 'https://x.test' })).toBe('plivo');
  });
  test('mock with credentials but only a local HTTP base', () => {
    expect(defaultProviderName({ ...keys, NODE_ENV: 'development' })).toBe('mock');
  });
});
