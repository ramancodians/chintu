import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import { z } from 'zod';
import { McpOAuthError } from './oauth-errors';

/** RFC 7591 client metadata as stored (public PKCE clients only). Ported from D10. */
export interface McpClientInformation {
  client_id: string;
  client_id_issued_at?: number;
  client_name?: string;
  client_uri?: string;
  logo_uri?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
  grant_types?: string[];
  response_types?: string[];
  scope?: string;
  client_secret?: string;
  [key: string]: unknown;
}

const invalid = (message: string) => new McpOAuthError('invalid_client_metadata', message);

// Native BlockList can panic on mapped IPv6 in Bun 1.3.11. Validate syntax
// first, canonicalize IPv6 dotted tails, then compare numeric network prefixes.
function ipNumber(address: string, family: 4 | 6): bigint {
  if (isIP(address) !== family) throw invalid('Invalid DNS address.');
  if (family === 4) return address.split('.').reduce((n, part) => (n << 8n) | BigInt(part), 0n);
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const halves = canonical.split('::');
  const left = halves[0]!.split(':').filter(Boolean);
  const right = (halves[1] ?? '').split(':').filter(Boolean);
  const groups: string[] =
    halves.length === 2
      ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
      : left;
  if (groups.length !== 8) throw invalid('Invalid DNS address.');
  return groups.reduce((n, group) => (n << 16n) | BigInt(`0x${group}`), 0n);
}

const privateRanges: { family: 4 | 6; value: bigint; shift: bigint }[] = [];
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['192.88.99.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  privateRanges.push({ family: 4, value: ipNumber(address, 4), shift: BigInt(32 - prefix) });
for (const [address, prefix] of [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  privateRanges.push({ family: 6, value: ipNumber(address, 6), shift: BigInt(128 - prefix) });
}

function isPrivateAddress(address: string, family: number): boolean {
  if (family !== 4 && family !== 6) return true;
  const value = ipNumber(address, family);
  return privateRanges.some(
    (range) => range.family === family && value >> range.shift === range.value >> range.shift,
  );
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

export function validMcpRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || value.length > 2048) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname));
  } catch {
    return false;
  }
}

/**
 * Exact match, except loopback redirects may use any port (RFC 8252 §7.3): native CLIs bind an
 * ephemeral port that their published metadata cannot know in advance.
 */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    return (
      a.protocol === 'http:' &&
      b.protocol === 'http:' &&
      LOOPBACK.includes(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

export function validateMcpClient(client: McpClientInformation): void {
  if (
    (client.token_endpoint_auth_method ?? 'none') !== 'none' ||
    !Array.isArray(client.redirect_uris) ||
    !client.redirect_uris.length ||
    client.redirect_uris.length > 10 ||
    !client.redirect_uris.every((uri) => typeof uri === 'string' && validMcpRedirect(uri)) ||
    (client.grant_types ?? []).some((type) => !['authorization_code', 'refresh_token'].includes(type)) ||
    (client.response_types ?? []).some((type) => type !== 'code')
  ) {
    throw invalid('Use a public PKCE client with HTTPS or loopback redirect URIs.');
  }
}

/** Dynamic client registration body (RFC 7591), bounded. */
export const registrationSchema = z
  .object({
    redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
    client_name: z.string().min(1).max(200).optional(),
    client_uri: z.string().max(2048).optional(),
    logo_uri: z.string().max(2048).optional(),
    scope: z.string().max(2000).optional(),
    token_endpoint_auth_method: z.string().max(100).optional(),
    grant_types: z.array(z.string().max(100)).max(5).optional(),
    response_types: z.array(z.string().max(100)).max(5).optional(),
    software_id: z.string().max(200).optional(),
    software_version: z.string().max(200).optional(),
  })
  .passthrough();

const metadataSchema = z.object({
  client_id: z.string(),
  client_name: z.string().min(1).max(200),
  redirect_uris: z.array(z.string()).min(1).max(10),
  token_endpoint_auth_method: z.literal('none').default('none'),
  grant_types: z.array(z.string()).default(['authorization_code', 'refresh_token']),
  response_types: z.array(z.string()).default(['code']),
});

/** CIMD: bounded HTTPS only, no redirects, and the vetted DNS result is pinned to the socket. */
export async function fetchMcpClientMetadata(clientId: string): Promise<McpClientInformation> {
  const url = new URL(clientId);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname === '/' ||
    (url.port && url.port !== '443') ||
    clientId.length > 2048 ||
    isIP(url.hostname.replace(/^\[|\]$/g, ''))
  )
    throw invalid('Invalid client metadata URL.');
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address, a.family))) {
    throw invalid('Client metadata must resolve to a public HTTPS server.');
  }
  const address = addresses.find((a) => a.family === 4) ?? addresses[0]!;
  const body = await new Promise<string>((resolve, reject) => {
    const request = https.get(
      url.href,
      {
        headers: { Accept: 'application/json' },
        timeout: 5000,
        signal: AbortSignal.timeout(5000),
        lookup: (_host, options, callback) => {
          if (typeof options === 'object' && options.all) callback(null, [address]);
          else callback(null, address.address, address.family);
        },
      },
      (response) => {
        if (response.statusCode !== 200 || !response.headers['content-type']?.includes('application/json')) {
          response.resume();
          reject(invalid('Cannot read client metadata.'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 32768) request.destroy(new Error('Client metadata too large.'));
          else chunks.push(chunk);
        });
        response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error('Client metadata timed out.')));
    request.on('error', reject);
  });
  const metadata = metadataSchema.parse(JSON.parse(body));
  if (metadata.client_id !== clientId) throw invalid('Client metadata identity mismatch.');
  validateMcpClient(metadata);
  return metadata;
}
