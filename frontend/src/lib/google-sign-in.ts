import { authApi } from '@/api/auth';

const PKCE_KEY = 'd10_google_pkce:user';
const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

export async function beginGoogleSignIn() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  );
  const returnUrl = `${window.location.origin}/auth/callback`;
  sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, createdAt: Date.now() }));
  const { url } = await authApi.startGoogle({ codeChallenge: challenge, returnUrl, purpose: 'user' });
  window.location.assign(url);
}

export function readGoogleHandoff(): { code: string; codeVerifier: string } {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const saved = sessionStorage.getItem(PKCE_KEY);
  sessionStorage.removeItem(PKCE_KEY);
  // Remove the single-use code before the page loads any further resources or navigates.
  params.delete('code');
  params.delete('error');
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${params.size ? `?${params}` : ''}`,
  );
  if (!code || !saved) throw new Error('Google sign-in was cancelled or expired. Please try again.');
  const parsed = JSON.parse(saved) as { verifier?: unknown; createdAt?: unknown };
  if (
    typeof parsed.verifier !== 'string' ||
    typeof parsed.createdAt !== 'number' ||
    Date.now() - parsed.createdAt > 10 * 60_000 ||
    parsed.createdAt > Date.now()
  )
    throw new Error('This Google sign-in has expired. Please try again.');
  return { code, codeVerifier: parsed.verifier };
}
