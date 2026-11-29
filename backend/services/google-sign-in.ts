import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { OAuth2Client, CodeChallengeMethod } from 'google-auth-library';
import type { PrismaClient } from '../generated/prisma/client';

export type GoogleIdentity = { subject: string; email: string; name: string; avatarUrl: string | null };
export class GoogleSignInError extends Error {
  constructor(
    message = 'This Google sign-in has expired. Please try again.',
    public status = 401,
  ) {
    super(message);
  }
}
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const random = () => randomBytes(32).toString('base64url');
const ttl = 10 * 60_000;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

function googleClient() {
  // Accept D10's GOOGLE_CLIENT_* names too: the lite app shares D10's Google OAuth client.
  const clientId = process.env.GOOGLE_SIGN_IN_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_SIGN_IN_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_SIGN_IN_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri)
    throw new GoogleSignInError('Google sign-in is not configured.', 503);
  return { client: new OAuth2Client(clientId, clientSecret, redirectUri), clientId };
}

/** Return targets are exact application routes on an allowlisted origin. */
function returnTarget(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GoogleSignInError('Invalid sign-in return address.', 400);
  }
  if (url.username || url.password || url.search || url.hash)
    throw new GoogleSignInError('Invalid sign-in return address.', 400);
  const origins = new Set<string>();
  if (process.env.APP_URL) origins.add(new URL(process.env.APP_URL).origin);
  if (process.env.DN_STUDIO_ORIGIN) origins.add(new URL(process.env.DN_STUDIO_ORIGIN).origin);
  if (process.env.NODE_ENV !== 'production') {
    for (const host of ['localhost', '127.0.0.1'])
      for (const port of [3000, 5173, 6173, 6194]) origins.add(`http://${host}:${port}`);
  }
  if (origins.has(url.origin) && url.pathname === '/auth/callback') return { returnUrl: url.href };
  throw new GoogleSignInError('Invalid sign-in return address.', 400);
}

export async function startGoogleSignIn(prisma: PrismaClient, input: unknown) {
  const body = input as {
    codeChallenge?: unknown;
    returnUrl?: unknown;
    purpose?: unknown;
  } | null;
  if (
    !body ||
    typeof body.codeChallenge !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(body.codeChallenge) ||
    typeof body.returnUrl !== 'string' ||
    body.returnUrl.length > 500 ||
    body.purpose !== 'user'
  )
    throw new GoogleSignInError('Invalid Google sign-in request.', 400);
  const { client } = googleClient();
  const target = returnTarget(body.returnUrl);
  const state = random(),
    nonce = random(),
    googleVerifier = random();
  await prisma.googleSignInAttempt.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.googleSignInAttempt.create({
    data: {
      stateHash: hash(state),
      nonce,
      googleVerifier,
      codeChallenge: body.codeChallenge,
      purpose: 'user',
      ...target,
      expiresAt: new Date(Date.now() + ttl),
    },
  });
  return {
    url: client.generateAuthUrl({
      scope: ['openid', 'email', 'profile'],
      state,
      nonce,
      prompt: 'select_account',
      code_challenge: hash(googleVerifier),
      code_challenge_method: CodeChallengeMethod.S256,
    }),
  };
}

/** State is claimed before provider exchange, including denied or failed attempts. No replay across replicas. */
export async function finishGoogleSignIn(
  prisma: PrismaClient,
  state: unknown,
  code: unknown,
  denied: boolean,
) {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new GoogleSignInError();
  const now = new Date();
  const attempt = await prisma.googleSignInAttempt.findUnique({ where: { stateHash: hash(state) } });
  if (!attempt || attempt.expiresAt <= now) throw new GoogleSignInError();
  const claimed = await prisma.googleSignInAttempt.updateMany({
    where: { id: attempt.id, callbackAt: null, expiresAt: { gt: now } },
    data: { callbackAt: now },
  });
  if (claimed.count !== 1) throw new GoogleSignInError();
  const target = new URL(attempt.returnUrl);
  try {
    if (denied || typeof code !== 'string' || !code || code.length > 4096) throw new GoogleSignInError();
    const { client, clientId } = googleClient();
    const { tokens } = await client.getToken({ code, codeVerifier: attempt.googleVerifier });
    if (!tokens.id_token) throw new GoogleSignInError();
    const payload = (
      await client.verifyIdToken({ idToken: tokens.id_token, audience: clientId })
    ).getPayload();
    if (
      !payload ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss) ||
      payload.aud !== clientId ||
      payload.exp * 1000 <= Date.now() ||
      payload.nonce !== attempt.nonce ||
      payload.email_verified !== true ||
      !payload.email ||
      !payload.sub
    )
      throw new GoogleSignInError();
    const handoff = random();
    await prisma.googleSignInAttempt.update({
      where: { id: attempt.id },
      data: {
        codeHash: hash(handoff),
        subject: payload.sub,
        email: payload.email.toLowerCase(),
        displayName: payload.name || payload.email.split('@')[0]!,
        avatarUrl: payload.picture || null,
        expiresAt: new Date(Date.now() + 90_000),
        googleVerifier: '',
        nonce: '',
      },
    });
    target.searchParams.set('code', handoff);
  } catch {
    // Provider errors may contain credentials or identity data. Never log them or put them in a redirect.
    target.searchParams.set('error', 'google_sign_in_failed');
  }
  return target.href;
}

/** Exchanges the one-time handoff code plus the client's PKCE verifier for the verified Google identity. */
export async function consumeGoogleIdentity(
  prisma: PrismaClient,
  body: unknown,
  purpose: 'user' = 'user',
): Promise<GoogleIdentity> {
  const input = body as { code?: unknown; codeVerifier?: unknown } | null;
  if (typeof input?.code !== 'string' || typeof input.codeVerifier !== 'string')
    throw new GoogleSignInError();
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.code) || !verifierPattern.test(input.codeVerifier))
    throw new GoogleSignInError();
  const attempt = await prisma.googleSignInAttempt.findUnique({ where: { codeHash: hash(input.code) } });
  if (
    !attempt ||
    !attempt.subject ||
    !attempt.email ||
    attempt.purpose !== purpose ||
    attempt.expiresAt <= new Date() ||
    attempt.consumedAt
  )
    throw new GoogleSignInError();
  const expected = Buffer.from(attempt.codeChallenge),
    actual = Buffer.from(hash(input.codeVerifier));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new GoogleSignInError();
  const consumed = await prisma.googleSignInAttempt.updateMany({
    where: { id: attempt.id, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date(), email: null, displayName: null, avatarUrl: null, subject: null },
  });
  if (consumed.count !== 1) throw new GoogleSignInError();
  return {
    subject: attempt.subject,
    email: attempt.email,
    name: attempt.displayName || attempt.email.split('@')[0]!,
    avatarUrl: attempt.avatarUrl,
  };
}
