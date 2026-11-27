/**
 * Direct Plivo outbound calling over the REST Call API (no LiveKit). Selected with CALLING_PROVIDER=plivo.
 *
 * `dial` asks Plivo to place the call and returns at once with Plivo's request_uuid (`pending: true`): the
 * call's progress then arrives on our answer/hangup callbacks (`plivo-router.ts`), which play the call's
 * pre-made Gemini TTS audio with <Play> and drive the lifecycle. Plivo must reach the public base URL
 * (D10_MCP_BASE_URL, HTTPS) for those callbacks.
 * Plivo docs: POST /v1/Account/{auth_id}/Call/ (from, to, answer_url, hangup_url…) → { request_uuid };
 * DELETE /v1/Account/{auth_id}/Request/{request_uuid}/ hangs up a call by request id.
 */
import { resolveMcpConfig } from '../../mcp/config';
import type { CallingProvider, DialInput, DialResult, RecordingResult, RoomAccess } from './types';

const DEFAULT_TIME_LIMIT_SECONDS = 300;
const RING_TIMEOUT_SECONDS = 45;

export class PlivoCallError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PlivoCallError';
  }
}

export interface PlivoProviderOptions {
  authId?: string;
  authToken?: string;
  /** Public HTTPS origin Plivo calls back (defaults to the MCP base URL). */
  publicBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Answer/hangup callback URLs for one call. */
export function plivoCallbackUrls(publicBaseUrl: string, callId: string) {
  const base = `${publicBaseUrl.replace(/\/+$/, '')}/api/calls/plivo`;
  return { answerUrl: `${base}/answer/${callId}`, hangupUrl: `${base}/hangup/${callId}` };
}

export class PlivoCallingProvider implements CallingProvider {
  readonly name = 'plivo';
  private readonly authId: string;
  private readonly authToken: string;
  private readonly publicBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PlivoProviderOptions = {}) {
    this.authId = options.authId ?? process.env.PLIVO_AUTH_ID?.trim() ?? '';
    this.authToken = options.authToken ?? process.env.PLIVO_AUTH_TOKEN?.trim() ?? '';
    this.publicBaseUrl = options.publicBaseUrl ?? resolveMcpConfig().baseUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    if (!this.authId || !this.authToken) throw new PlivoCallError('Plivo calling is not configured');
    const response = await this.fetchImpl(
      `https://api.plivo.com/v1/Account/${encodeURIComponent(this.authId)}${path}`,
      {
        method,
        signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.authId}:${this.authToken}`).toString('base64')}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
    );
    const data = (await response.json().catch(() => ({}))) as T & { error?: string; message?: string };
    if (!response.ok)
      throw new PlivoCallError(
        `Plivo ${response.status}: ${String(data.error ?? data.message ?? 'request failed').slice(0, 200)}`,
        response.status,
      );
    return data;
  }

  async dial(input: DialInput): Promise<DialResult> {
    if (!input.callerId) throw new PlivoCallError('No caller ID: assign the business a phone number first');
    if (!this.publicBaseUrl.startsWith('https://'))
      throw new PlivoCallError('Plivo needs a public HTTPS base URL (D10_MCP_BASE_URL) for call callbacks');
    const { answerUrl, hangupUrl } = plivoCallbackUrls(this.publicBaseUrl, input.callId);
    const result = await this.request<{ request_uuid?: string | string[] }>('POST', '/Call/', {
      from: input.callerId.replace(/^\+/, ''),
      to: input.destination.replace(/^\+/, ''),
      answer_url: answerUrl,
      answer_method: 'POST',
      hangup_url: hangupUrl,
      hangup_method: 'POST',
      ring_timeout: RING_TIMEOUT_SECONDS,
      time_limit: input.maxCallDurationSeconds ?? DEFAULT_TIME_LIMIT_SECONDS,
    });
    const requestUuid = Array.isArray(result.request_uuid) ? result.request_uuid[0] : result.request_uuid;
    if (!requestUuid) throw new PlivoCallError('Plivo did not return a request id');
    return { providerCallId: requestUuid, pending: true };
  }

  /** Hang up by Plivo request id (works while ringing and after answer). */
  async hangupRequest(requestUuid: string): Promise<void> {
    await this.request('DELETE', `/Request/${encodeURIComponent(requestUuid)}/`);
  }

  async hangup(): Promise<void> {
    // Room-based hangup is a LiveKit concept; Plivo calls end via hangupRequest or the <Hangup/> in our XML.
  }

  async roomAccess(): Promise<RoomAccess> {
    throw new PlivoCallError('Live listening needs the LiveKit provider');
  }

  async startRecording(): Promise<RecordingResult | null> {
    return null;
  }
}
