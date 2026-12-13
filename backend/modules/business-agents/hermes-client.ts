export interface HermesRuntime {
  /** Private origin and credential resolved by Chintu's runtime directory. */
  endpoint: URL;
  apiKey: string;
  /** Managed instances use their own socket. The HTTP host is local metadata in this mode. */
  socketPath?: string;
}

export function sameHermesRuntime(left: HermesRuntime, right: HermesRuntime | null): boolean {
  return Boolean(
    right &&
    left.endpoint.href === right.endpoint.href &&
    left.socketPath === right.socketPath &&
    left.apiKey === right.apiKey,
  );
}

export type HermesHistoryMessage = {
  role: 'user' | 'assistant';
  content: string;
};

export type HermesTurn = {
  turnId: string;
  text: string;
  /** Instructions from the Chintu service, with untrusted content supplied in text. */
  instructions?: string;
  /** A configured API alias selected by the authenticated Chintu caller service. */
  model?: string;
  timeoutMs: number;
  signal?: AbortSignal;
} & (
  | { sessionId: string; history?: never }
  | { sessionId?: never; history: readonly HermesHistoryMessage[] }
);

export class HermesTurnError extends Error {
  constructor(readonly reason: 'unavailable' | 'interrupted') {
    super(`Hermes turn ${reason}`);
  }
}

/** This first reception lane runs against gateways with no enabled built-in toolsets. */
export async function hasNoEnabledHermesToolsets(runtime: HermesRuntime): Promise<boolean> {
  try {
    const response = await fetch(new URL('/v1/toolsets', runtime.endpoint), {
      ...(runtime.socketPath ? { unix: runtime.socketPath } : {}),
      headers: { Authorization: `Bearer ${runtime.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return false;
    const catalog = (await response.json()) as { platform?: string; data?: Array<{ enabled?: boolean }> };
    return (
      catalog?.platform === 'api_server' &&
      Array.isArray(catalog.data) &&
      catalog.data.length > 0 &&
      catalog.data.every((entry) => entry?.enabled === false)
    );
  } catch {
    return false;
  }
}

export async function hasHermesModelRoute(runtime: HermesRuntime, model: string): Promise<boolean> {
  try {
    const response = await fetch(new URL('/v1/models', runtime.endpoint), {
      ...(runtime.socketPath ? { unix: runtime.socketPath } : {}),
      headers: { Authorization: `Bearer ${runtime.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) return false;
    const result = (await response.json()) as { data?: Array<{ id?: string }> };
    return Array.isArray(result?.data) && result.data.some((entry) => entry?.id === model);
  } catch {
    return false;
  }
}

/**
 * Private server-to-server text transport. Callers must resolve the runtime, actor and
 * model policy before reaching this boundary. A lost reply never triggers an automatic retry.
 */
export async function runHermesTurn(runtime: HermesRuntime, turn: HermesTurn): Promise<string> {
  const origin = runtime.endpoint;
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !runtime.apiKey.trim()
  ) {
    throw new TypeError('Invalid Hermes runtime configuration');
  }
  const opaqueId = /^[A-Za-z0-9_-]{1,128}$/;
  if (
    (turn.sessionId !== undefined && !opaqueId.test(turn.sessionId)) ||
    !opaqueId.test(turn.turnId) ||
    !turn.text.trim() ||
    !Number.isInteger(turn.timeoutMs) ||
    turn.timeoutMs < 1 ||
    turn.timeoutMs > 30_000
  ) {
    throw new TypeError('Invalid Hermes turn');
  }

  const timeout = AbortSignal.timeout(turn.timeoutMs);
  const signal = turn.signal ? AbortSignal.any([timeout, turn.signal]) : timeout;
  let data: { choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }> };
  try {
    const response = await fetch(new URL('/v1/chat/completions', origin), {
      ...(runtime.socketPath ? { unix: runtime.socketPath } : {}),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runtime.apiKey}`,
        'Content-Type': 'application/json',
        ...(turn.sessionId ? { 'X-Hermes-Session-Id': turn.sessionId } : {}),
        'Idempotency-Key': turn.turnId,
      },
      body: JSON.stringify({
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.history ? { store: false } : {}),
        messages: [
          ...(turn.instructions ? [{ role: 'system', content: turn.instructions }] : []),
          ...(turn.history ?? []),
          { role: 'user', content: turn.text },
        ],
        stream: false,
      }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new HermesTurnError('unavailable');
    data = (await response.json()) as typeof data;
  } catch {
    throw new HermesTurnError(signal.aborted ? 'interrupted' : 'unavailable');
  }

  const choice = data?.choices?.[0];
  const text = choice?.message?.content;
  if (choice?.finish_reason !== 'stop' || typeof text !== 'string' || !text.trim()) {
    throw new HermesTurnError('unavailable');
  }
  return text.trim();
}
