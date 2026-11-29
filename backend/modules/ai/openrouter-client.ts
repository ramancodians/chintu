const origin = 'https://openrouter.ai/api/v1/';
const defaultTimeoutMs = 60_000;

type Endpoint = 'audio/transcriptions' | 'chat/completions' | 'audio/speech' | 'images';

export function openRouterApiKey(env = process.env): string | undefined {
  return env.OPENROUTER_API_KEY?.trim() || undefined;
}

export function createOpenRouterClient({
  apiKey,
  fetch: request = globalThis.fetch,
}: {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}) {
  return {
    post(
      path: Endpoint,
      body: Record<string, unknown>,
      options: { signal?: AbortSignal; timeoutMs?: number } = {},
    ): Promise<Response> {
      const deadline = AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs);
      const provider =
        body.provider && typeof body.provider === 'object' && !Array.isArray(body.provider)
          ? body.provider
          : {};
      return request(new URL(path, origin), {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, provider: { ...provider, data_collection: 'deny' } }),
        signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
        redirect: 'error',
      });
    },
  };
}
