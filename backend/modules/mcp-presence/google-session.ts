import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { McpDomainError } from '../mcp/contracts';
import { businessManageScope, googlePresencePath } from './google';

export const browserCookie = 'd10_gbp_owner';
export const browserLifetime = 30 * 60 * 1000;
export const opaque = () => randomBytes(32).toString('base64url');
export const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');
const identifier = /^[a-zA-Z\d_-]{1,128}$/;

export function cookieToken(header?: string) {
  return header
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${browserCookie}=`))
    ?.slice(browserCookie.length + 1);
}

export function ownerReturnPath(path: string) {
  const base = 'https://d10.invalid';
  try {
    const url = new URL(path, base);
    const businessId = url.searchParams.get('business');
    if (url.origin !== base || !businessId || !identifier.test(businessId)) return null;
    if (![googlePresencePath, `${googlePresencePath}/draft`].includes(url.pathname)) return null;
    return { businessId, path: url.pathname + url.search };
  } catch {
    return null;
  }
}

type Client = { clientId: string; clientSecret: string; redirectUri: string };
const tokenFields = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  scope: z.string(),
});

export function googleConsentUrl(config: Client, state: string, verifier: string) {
  const query = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: businessManageScope,
    access_type: 'online',
    prompt: 'select_account consent',
    state,
    code_challenge: sha256(verifier),
    code_challenge_method: 'S256',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${query}`;
}

export async function authorizedGoogleToken(config: Client, code: string, verifier: string) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    code,
    code_verifier: verifier,
    grant_type: 'authorization_code',
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) {
    const token = tokenFields.safeParse(await response.json());
    if (token.success && token.data.scope.split(' ').includes(businessManageScope)) return token.data;
  }
  throw new McpDomainError(
    'GOOGLE_SIGN_IN_REQUIRED',
    'Google did not grant Business Profile access. Sign in again.',
  );
}

export async function revokeGoogleToken(token: string) {
  await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    body: new URLSearchParams({ token }),
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
}

function encryptionKey(secret: string) {
  return createHmac('sha256', secret).update('d10-lite:google-presence-browser-credential:v1').digest();
}

export function encryptCredential(secret: string, sessionId: string, credential: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(secret), iv).setAAD(
    Buffer.from(sessionId, 'utf8'),
  );
  const encrypted = Buffer.concat([cipher.update(credential, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((value) => value.toString('base64url')).join('.');
}

export function readCredential(secret: string, session: { id: string; credential: string | null }) {
  const { id, credential } = session;
  if (credential) {
    try {
      const [iv, tag, encrypted] = credential.split('.').map((value) => Buffer.from(value, 'base64url'));
      if (!iv || !tag || !encrypted) throw new Error('Invalid stored credential.');
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey(secret), iv)
        .setAAD(Buffer.from(id, 'utf8'))
        .setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    } catch {
      // A rotated application secret requires another Google sign-in.
    }
  }
  throw new McpDomainError('GOOGLE_SIGN_IN_REQUIRED', 'Sign in to Google in the owner console first.');
}
