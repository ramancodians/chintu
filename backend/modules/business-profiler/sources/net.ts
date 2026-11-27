/**
 * Network hygiene for fetching third-party pages (business websites, directory listings).
 * - http(s) only, default ports only, no credentials in URLs
 * - DNS-resolved private / loopback / link-local / CGNAT / metadata addresses are refused (SSRF guard),
 *   re-checked on every redirect hop (redirects are followed manually)
 * - per-request timeout and response size cap (the body is streamed and cut at the cap)
 * - a polite, generic User-Agent
 * - a process-wide concurrency limit
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const USER_AGENT = 'D10LiteBusinessProfiler/1.0 (+business profile builder)';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1_500_000;
const MAX_REDIRECTS = 5;
const MAX_CONCURRENT = 4;

export class FetchBlockedError extends Error {}

// ── concurrency ─────────────────────────────────────────────────────────────
let active = 0;
const waiting: Array<() => void> = [];
async function withSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  try {
    return await run();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

// ── address checks ──────────────────────────────────────────────────────────
function ipv4Private(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return ipv4Private(ip);
  if (family === 6) {
    const lower = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return ipv4Private(mapped[1]!);
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    );
  }
  return true;
}

/** Throws FetchBlockedError unless `raw` is a public http(s) URL. Returns the parsed URL. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchBlockedError('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchBlockedError('Only http(s) URLs');
  if (url.username || url.password) throw new FetchBlockedError('Credentials in URL');
  if (url.port && url.port !== '80' && url.port !== '443') throw new FetchBlockedError('Non-standard port');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  )
    throw new FetchBlockedError('Private host');
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address)))
    throw new FetchBlockedError('Private address');
  return url;
}

export interface FetchedPage {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  fetchedAt: string;
  truncated: boolean;
}

async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

/**
 * GET a public page as text. Non-text content types are refused. Returns null-safe errors as throws;
 * callers record the failure and continue.
 */
export async function safeFetchText(
  raw: string,
  options: { timeoutMs?: number; maxBytes?: number; accept?: string } = {},
): Promise<FetchedPage> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return withSlot(async () => {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = raw;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const url = await assertPublicUrl(current);
      const response = await fetch(url, {
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: options.accept ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'Accept-Language': 'en-IN,en;q=0.8',
        },
      });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel().catch(() => undefined);
        current = new URL(location, url).toString();
        continue;
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType && !/text\/|html|xml|json/i.test(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        throw new FetchBlockedError(`Unsupported content type ${contentType.split(';')[0]}`);
      }
      const { text, truncated } = await readCapped(response, maxBytes);
      return {
        url: raw,
        finalUrl: url.toString(),
        status: response.status,
        contentType,
        body: text,
        fetchedAt: new Date().toISOString(),
        truncated,
      };
    }
    throw new FetchBlockedError('Too many redirects');
  });
}

/**
 * Read the `Location` of one redirect without following it (the target is never fetched). Used for Google
 * grounding redirect links. Same SSRF checks, timeout and concurrency limit as safeFetchText; the body is
 * discarded. Returns null when the URL does not redirect.
 */
export async function readRedirectLocation(raw: string, timeoutMs = 5_000): Promise<string | null> {
  return withSlot(async () => {
    const url = await assertPublicUrl(raw);
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': USER_AGENT },
    });
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return null;
    return new URL(location, url).toString();
  });
}

/** Short, log-safe reason for a failed fetch. */
export function fetchErrorReason(error: unknown): string {
  if (error instanceof FetchBlockedError) return error.message;
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return 'Timed out';
  return 'Fetch failed';
}
