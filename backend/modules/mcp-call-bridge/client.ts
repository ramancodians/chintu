import { z } from 'zod';

const opaqueId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const e164 = z.string().regex(/^\+[1-9]\d{7,14}$/);
const bindingValue = z
  .object({
    business_id: opaqueId,
    tenant_id: opaqueId,
    phone_number: e164,
    read_transcript: z.boolean().default(false),
  })
  .strict();

export type CallBridgeBinding = z.output<typeof bindingValue>;
export type CallBridgeConfig = { origin: string; apiKey: string; bindings: CallBridgeBinding[] };

export function loadCallingBridgeConfig(env = process.env): CallBridgeConfig | null {
  const urlValue = env.D10_LITE_CALLING_BRIDGE_URL?.trim();
  const apiKey = env.D10_LITE_CALLING_BRIDGE_API_KEY?.trim();
  const bindingValueText = env.D10_LITE_CALLING_BRIDGE_BINDINGS?.trim();
  if (!urlValue && !apiKey && !bindingValueText) return null;
  if (!urlValue || !apiKey || !bindingValueText || apiKey.length > 1024 || bindingValueText.length > 48_000)
    throw new Error('Configure the Calling Service bridge URL, key and bindings together.');
  let origin: string;
  try {
    const url = new URL(urlValue);
    if (
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('Invalid origin');
    origin = url.origin;
  } catch {
    throw new Error('The Calling Service bridge URL must be an HTTPS origin or a loopback HTTP fixture.');
  }
  let bindings: CallBridgeBinding[];
  try {
    bindings = z.array(bindingValue).min(1).max(50).parse(JSON.parse(bindingValueText));
    if (
      [...(['business_id', 'tenant_id', 'phone_number'] as const)].some(
        (field) => new Set(bindings.map((binding) => binding[field])).size !== bindings.length,
      )
    )
      throw new Error('Duplicate binding');
  } catch {
    throw new Error('Configure unique Calling Service bridge business IDs, tenant IDs and E.164 numbers.');
  }
  return { origin, apiKey, bindings };
}

const date = z.iso.datetime({ offset: true });
const nullableDate = date.nullish().transform((value) => value ?? null);
const nullableString = z
  .string()
  .nullish()
  .transform((value) => value ?? null);
const callStatus = z.enum(['PREPARED', 'DIALING', 'RINGING', 'ANSWERED', 'COMPLETED', 'FAILED']);
const disconnectReason = z.enum([
  'LOCAL_HANGUP',
  'REMOTE_HANGUP',
  'CALLER_CANCELLED',
  'DECLINED',
  'BUSY',
  'NO_ANSWER',
  'NETWORK_FAILURE',
  'PROVIDER_FAILURE',
  'UNKNOWN',
]);

// Port of the server SDK read contracts. Ignore transcripts and all billing/provider extras on history reads.
const callSnapshot = z.object({
  id: opaqueId,
  direction: z.literal('INBOUND'),
  fromNumber: nullableString,
  toNumber: nullableString,
  remoteNumber: nullableString,
  displayName: nullableString,
  status: callStatus,
  providerStatus: nullableString,
  disconnectReason: disconnectReason.nullish().transform((value) => value ?? null),
  disconnectCode: nullableString,
  endedBy: z
    .enum(['LOCAL', 'REMOTE', 'PROVIDER', 'SYSTEM', 'UNKNOWN'])
    .nullish()
    .transform((value) => value ?? null),
  ringingAt: nullableDate,
  startedAt: nullableDate,
  answeredAt: nullableDate,
  completedAt: nullableDate,
  createdAt: date,
  updatedAt: date,
  durationSeconds: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .nullish()
    .transform((value) => value ?? null),
});
export type CallSnapshot = z.output<typeof callSnapshot>;
const cursorValue = z.string().min(1).max(1_000);
const callPage = z.object({ calls: z.array(callSnapshot).max(25), nextCursor: cursorValue.nullable() });
const numberView = z.object({
  number: z.object({ phoneNumber: z.string().nullable(), status: z.string() }).nullable(),
});
const voiceView = z.object({
  call: z.object({
    callId: opaqueId,
    status: callStatus,
    summary: nullableString,
    transcript: nullableString,
    recordingConsentStatus: z.string(),
  }),
});

export class CallBridgeError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
  ) {
    super(code);
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const maxBytes = 8 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > maxBytes)
    throw new CallBridgeError('response_too_large');
  const reader = response.body?.getReader();
  if (!reader) throw new CallBridgeError('invalid_response');
  try {
    let bytes = 0;
    let decoded = '';
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new CallBridgeError('response_too_large');
      decoded += decoder.decode(value, { stream: true });
    }
    return JSON.parse(decoded + decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof CallBridgeError) throw error;
    throw new CallBridgeError('invalid_response');
  } finally {
    reader.releaseLock();
  }
}

export type CallingBridgeFetch = (input: URL, init: RequestInit) => Promise<Response>;

export function createCallingBridgeClient(config: CallBridgeConfig, http: CallingBridgeFetch = fetch) {
  async function get<S extends z.ZodType>(
    binding: CallBridgeBinding,
    path: string,
    shape: S,
    query?: URLSearchParams,
  ) {
    const tenantId = opaqueId.parse(binding.tenant_id);
    const url = new URL(`/v1/tenants/${encodeURIComponent(tenantId)}/${path}`, config.origin);
    if (query) url.search = query.toString();
    let response: Response;
    try {
      response = await http(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new CallBridgeError('upstream_unavailable');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new CallBridgeError(
        response.status === 401 || response.status === 403 ? 'upstream_denied' : 'upstream_unavailable',
        response.status,
      );
    }
    const result = shape.safeParse(await boundedJson(response));
    if (!result.success) throw new CallBridgeError('invalid_response');
    return result.data;
  }
  return {
    async verifyNumber(binding: CallBridgeBinding) {
      const { number } = await get(binding, 'number', numberView);
      if (number?.status !== 'ACTIVE' || number.phoneNumber !== binding.phone_number)
        throw new CallBridgeError('inbound_number_unverified');
    },
    async listInbound(binding: CallBridgeBinding, window: { from: Date; to: Date; cursor?: string }) {
      const query = new URLSearchParams({
        direction: 'INBOUND',
        limit: '25',
        createdFrom: window.from.toISOString(),
        createdTo: window.to.toISOString(),
      });
      if (window.cursor) query.set('cursor', cursorValue.parse(window.cursor));
      const page = await get(binding, 'calls', callPage, query);
      if (page.nextCursor && (!page.calls.length || page.nextCursor === window.cursor))
        throw new CallBridgeError('invalid_cursor');
      if (
        page.calls.some(({ createdAt }) => {
          const created = Date.parse(createdAt);
          return created < window.from.getTime() || created > window.to.getTime();
        })
      )
        throw new CallBridgeError('invalid_call_window');
      return page;
    },
    async getVoiceCall(binding: CallBridgeBinding, callId: string) {
      const id = opaqueId.parse(callId);
      const { call } = await get(binding, `voice-calls/${encodeURIComponent(id)}`, voiceView);
      if (call.callId !== id) throw new CallBridgeError('invalid_response');
      return call;
    },
  };
}

export type CallingBridgeClient = ReturnType<typeof createCallingBridgeClient>;
