/** Mirrors calling-service src/providers/index.ts; selected by CALLING_PROVIDER (see defaultProviderName). */
import { resolveMcpConfig } from '../../mcp/config';
import { LiveKitPlivoProvider } from './livekit-plivo';
import { MockCallingProvider } from './mock';
import { PlivoCallingProvider } from './plivo';
import type { CallingProvider } from './types';

export type CallingProviderName = 'mock' | 'livekit-plivo' | 'plivo';

/**
 * Default provider when CALLING_PROVIDER is unset: real Plivo calling once Plivo credentials exist and the server
 * has a public HTTPS base URL for callbacks (calling is the main feature); otherwise the mock.
 */
export function defaultProviderName(env: NodeJS.ProcessEnv = process.env): CallingProviderName {
  if (!env.PLIVO_AUTH_ID?.trim() || !env.PLIVO_AUTH_TOKEN?.trim()) return 'mock';
  try {
    return resolveMcpConfig(env).baseUrl.startsWith('https://') ? 'plivo' : 'mock';
  } catch {
    return 'mock';
  }
}

export function createProvider(name: string | undefined = process.env.CALLING_PROVIDER): CallingProvider {
  const selected = name?.trim() || defaultProviderName();
  if (selected === 'mock') return new MockCallingProvider();
  if (selected === 'livekit-plivo') return new LiveKitPlivoProvider();
  if (selected === 'plivo') return new PlivoCallingProvider();
  throw new Error(`Unknown CALLING_PROVIDER "${selected}" (expected mock | plivo | livekit-plivo)`);
}

export { MockCallingProvider } from './mock';
export { PlivoCallingProvider, PlivoCallError, plivoCallbackUrls } from './plivo';
export { LiveKitPlivoProvider, CallingProviderNotConfiguredError } from './livekit-plivo';
export {
  SipDialError,
  type CallingProvider,
  type DialInput,
  type DialResult,
  type RecordingResult,
  type RoomAccess,
} from './types';
