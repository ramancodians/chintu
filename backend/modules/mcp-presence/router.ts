import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router, urlencoded, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type { GooglePresenceBrowserSession, PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { McpDomainError, stableJson } from '../mcp/contracts';
import {
  draftPayload,
  googleId,
  googlePresenceConfig,
  googlePresencePath,
  performanceFields,
  type GoogleDraft,
} from './google';
import {
  applyGoogleDraft,
  googleAccounts,
  googleLocation,
  googleLocations,
  googlePerformance,
  googleReview,
  googleReviews,
  GoogleRequestError,
} from './google-client';
import { browseLink, escapeHtml, form, googlePage, ownerSessionScript, ownerStyles } from './google-page';
import {
  authorizedGoogleToken,
  browserCookie,
  browserLifetime,
  cookieToken,
  encryptCredential,
  googleConsentUrl,
  opaque,
  ownerReturnPath,
  readCredential,
  revokeGoogleToken,
  sha256,
} from './google-session';

const codeValue = z.string().min(1).max(3_000);
const pageValue = z.string().min(1).max(3_000).optional();
const draftId = z.uuid();
const sessionInput = z.object({ path: z.string().max(1_500) }).strict();

function sameToken(expected: string, value: unknown) {
  if (typeof value !== 'string' || Buffer.byteLength(expected) !== Buffer.byteLength(value)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(value));
}

function requireBrowserPost(req: Request, origin: string) {
  if (req.get('origin') !== origin || !['same-origin', 'none'].includes(req.get('sec-fetch-site') ?? ''))
    throw new McpDomainError('FORBIDDEN', 'Open this form in the Chintu owner console.');
}

function cookieSettings(origin: string) {
  return {
    httpOnly: true,
    secure: origin.startsWith('https:'),
    sameSite: 'lax' as const,
    path: googlePresencePath,
  };
}

function isPlaceMatch(expected: string | null, actual?: string) {
  return !expected || expected === actual;
}

export function createGooglePresenceRouter(prisma: PrismaClient, jwtSecret: string) {
  const router = Router();
  const limit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 80,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  router.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'none'",
    });
    next();
  });
  router.use(urlencoded({ extended: false, limit: '8kb', parameterLimit: 12 }));
  router.use(limit);
  router.get('/owner.css', (_req, res) => {
    res.type('css').send(ownerStyles);
  });
  router.get('/owner.js', (_req, res) => {
    res.type('js').send(ownerSessionScript);
  });

  async function findOwnerBusiness(businessId: string, ownerId: string) {
    return prisma.business.findFirst({
      where: { id: businessId, userId: ownerId },
      select: { id: true, name: true, placeId: true },
    });
  }

  async function sessionFrom(req: Request) {
    const bearer = cookieToken(req.get('cookie'));
    if (!bearer || !/^[A-Za-z\d_-]{43}$/.test(bearer)) return null;
    const session = await prisma.googlePresenceBrowserSession.findFirst({
      where: { id: sha256(bearer), expiresAt: { gt: new Date() } },
    });
    if (!session) return null;
    const business = await findOwnerBusiness(session.businessId, session.ownerId);
    return business ? { session, business } : null;
  }

  async function requireSession(req: Request) {
    const config = googlePresenceConfig();
    if (!config)
      throw new McpDomainError(
        'GOOGLE_INTEGRATION_UNAVAILABLE',
        'This Chintu deployment has no Google Business Profile integration.',
      );
    requireBrowserPost(req, config.origin);
    const auth = await sessionFrom(req);
    if (!auth || !sameToken(auth.session.csrf, req.body?.csrf))
      throw new McpDomainError('FORBIDDEN', 'Open a fresh business owner session and try again.');
    return { ...auth, config };
  }

  async function requireBinding(session: GooglePresenceBrowserSession) {
    const binding = await prisma.googlePresenceBinding.findUnique({
      where: { businessId: session.businessId },
    });
    if (!binding)
      throw new McpDomainError(
        'LOCATION_PAIRING_REQUIRED',
        'Pair your Google location from the owner console.',
      );
    return binding;
  }

  async function activeDraft(session: GooglePresenceBrowserSession, rawId: unknown) {
    const id = draftId.parse(rawId);
    const draft = await prisma.googlePresenceDraft.findFirst({
      where: { id, businessId: session.businessId, ownerId: session.ownerId, expiresAt: { gt: new Date() } },
    });
    if (!draft) throw new McpDomainError('NOT_FOUND', 'This draft was not found or has expired.');
    return draft;
  }

  function confirmation(sessionId: string, id: string, data: unknown) {
    return createHmac('sha256', jwtSecret)
      .update(stableJson(['d10:google-owner-consent:v1', sessionId, id, data]))
      .digest('base64url');
  }

  function pairingChoice(session: GooglePresenceBrowserSession, account: string, location: string) {
    // Prove the pair was returned by a Google account's listing response in this signed-in session.
    return confirmation(session.id, 'pair-location', {
      account,
      location,
      signedInCredential: session.credential,
    });
  }

  async function readDraftTarget(
    token: string,
    binding: { account: string; location: string },
    draft: GoogleDraft,
  ) {
    const location = await googleLocation(token, binding);
    if (location.name !== `locations/${binding.location}`)
      throw new McpDomainError('NOT_FOUND', 'Google did not return the paired location.');
    if (draft.kind !== 'REVIEW_REPLY') return { location, review: null };
    const review = await googleReview(token, binding, draft.data.review_id);
    if (review.reviewId !== draft.data.review_id)
      throw new McpDomainError('NOT_FOUND', 'Google did not return the reply target.');
    return { location, review };
  }

  router.post('/session', requireUserAuth(jwtSecret), async (req, res) => {
    const config = googlePresenceConfig();
    if (!config) {
      res.status(503).json({ error: 'Google Business Profile integration is unavailable.' });
      return;
    }
    requireBrowserPost(req, config.origin);
    const { path } = sessionInput.parse(req.body);
    const target = ownerReturnPath(path);
    const ownerId = (req as UserAuthedRequest).userId;
    if (!target || !(await findOwnerBusiness(target.businessId, ownerId))) {
      res.status(403).json({ error: 'An owner session is required for this business.' });
      return;
    }
    const previousCookie = cookieToken(req.get('cookie'));
    const cookie = opaque();
    await prisma.$transaction([
      prisma.googlePresenceBrowserSession.deleteMany({
        where: {
          OR: [
            { expiresAt: { lte: new Date() } },
            ...(previousCookie ? [{ id: sha256(previousCookie) }] : []),
          ],
        },
      }),
      prisma.googlePresenceBrowserSession.create({
        data: {
          id: sha256(cookie),
          businessId: target.businessId,
          ownerId,
          csrf: opaque(),
          returnPath: target.path,
          expiresAt: new Date(Date.now() + browserLifetime),
        },
      }),
    ]);
    res.cookie(browserCookie, cookie, { ...cookieSettings(config.origin), maxAge: browserLifetime });
    res.status(204).end();
  });

  router.post('/connect', async (req, res) => {
    const { config, session } = await requireSession(req);
    const state = opaque();
    const verifier = opaque();
    const saved = await prisma.googlePresenceBrowserSession.updateMany({
      where: { id: session.id, expiresAt: { gt: new Date() } },
      data: { stateHash: sha256(state), verifier, credential: null },
    });
    if (!saved.count)
      throw new McpDomainError('FORBIDDEN', 'Use the latest Google sign-in from this browser.');
    res.redirect(303, googleConsentUrl(config, state, verifier));
  });

  router.get('/callback', async (req, res) => {
    const config = googlePresenceConfig();
    const auth = await sessionFrom(req);
    const state = codeValue.safeParse(req.query.state);
    const code = codeValue.safeParse(req.query.code);
    if (!config || !auth || !state.success || !code.success || !auth.session.verifier)
      throw new McpDomainError(
        'GOOGLE_SIGN_IN_REQUIRED',
        'Google sign-in was not completed. Reopen the owner console.',
      );
    const { session } = auth;
    const stateHash = sha256(state.data);
    if (!sameToken(session.stateHash ?? '', stateHash))
      throw new McpDomainError('FORBIDDEN', 'Google sign-in did not match this browser session.');
    const exchangeHash = sha256(opaque());
    const claim = await prisma.googlePresenceBrowserSession.updateMany({
      where: { id: session.id, stateHash, expiresAt: { gt: new Date() } },
      data: { stateHash: exchangeHash, verifier: null },
    });
    if (!claim.count) throw new McpDomainError('FORBIDDEN', 'Open a fresh Google sign-in request.');
    const token = await authorizedGoogleToken(config, code.data, session.verifier!);
    const saved = await prisma.googlePresenceBrowserSession.updateMany({
      where: { id: session.id, stateHash: exchangeHash, expiresAt: { gt: new Date() } },
      data: {
        stateHash: null,
        credential: encryptCredential(jwtSecret, session.id, token.access_token),
        expiresAt: new Date(
          Math.min(session.expiresAt.getTime(), Date.now() + (token.expires_in ?? 1_800) * 1_000),
        ),
      },
    });
    if (!saved.count)
      throw new McpDomainError('FORBIDDEN', 'Use the latest Google sign-in from this browser.');
    res.redirect(303, session.returnPath);
  });

  router.post('/end', async (req, res) => {
    const { config, session } = await requireSession(req);
    await prisma.googlePresenceBrowserSession.deleteMany({ where: { id: session.id } });
    res.clearCookie(browserCookie, cookieSettings(config.origin));
    googlePage(res, 'Owner session ended', '<p>The browser’s Google access was cleared from Chintu.</p>');
  });

  router.post('/disconnect', async (req, res) => {
    const { config, session } = await requireSession(req);
    const token = session.credential ? readCredential(jwtSecret, session) : null;
    await prisma.$transaction([
      prisma.googlePresenceBinding.deleteMany({ where: { businessId: session.businessId } }),
      prisma.googlePresenceBrowserSession.deleteMany({ where: { businessId: session.businessId } }),
    ]);
    res.clearCookie(browserCookie, cookieSettings(config.origin));
    if (token) await revokeGoogleToken(token).catch(() => {});
    googlePage(
      res,
      'Google location disconnected',
      '<p>Chintu no longer has a paired location or active owner session for this business.</p>',
    );
  });

  router.get(['/', '/draft'], async (req, res) => {
    if (!googlePresenceConfig()) {
      googlePage(
        res,
        'Google Business Profile',
        '<p>This Chintu deployment has no Google Business Profile integration. Open Google directly.</p>',
        503,
      );
      return;
    }
    const target = ownerReturnPath(req.originalUrl);
    if (!target) {
      googlePage(
        res,
        'Google Business Profile',
        '<p>Open the owner console link for your business from Chintu or your assistant.</p>',
        400,
      );
      return;
    }
    const auth = await sessionFrom(req);
    if (!auth || target.businessId !== auth.session.businessId) {
      googlePage(
        res,
        'Google Business Profile',
        `<p>Use your signed-in Chintu account to open the business owner console.</p>
        <button type="button" id="start-session">Continue as Chintu owner</button><p id="session-status" role="status"></p>
        <script defer src="${googlePresencePath}/owner.js"></script>`,
      );
      return;
    }
    const { session, business } = auth;
    if (!session.credential) {
      googlePage(
        res,
        business.name,
        `<p>Sign in to Google to authorize this browser session.</p>
        ${form('connect', session.csrf, 'Sign in to Google')}`,
      );
      return;
    }
    const ending = `<p>${form('end', session.csrf, 'End browser session')}</p>`;
    if (req.path === '/draft') {
      const draft = await activeDraft(session, req.query.id);
      const canPublish = draft.status === 'PENDING';
      const content = canPublish ? `<pre>${escapeHtml(JSON.stringify(draft.payload, null, 2))}</pre>` : '';
      googlePage(
        res,
        `Google draft for ${business.name}`,
        `<p>Status: ${escapeHtml(draft.status)}</p>
        ${draft.providerRef ? `<p>Google reference: ${escapeHtml(draft.providerRef)}</p>` : ''}
        ${content}
        ${canPublish ? form('draft/preview', session.csrf, 'Review in Google', { id: draft.id }) : ''}
        ${['EXECUTING', 'UNKNOWN'].includes(draft.status) ? '<p>Check Google directly before attempting this change again.</p>' : ''}
        ${ending}`,
      );
      return;
    }
    const binding = await prisma.googlePresenceBinding.findUnique({ where: { businessId: business.id } });
    const range = performanceFields.safeParse({
      from: req.query.from,
      to: req.query.to,
      metrics: typeof req.query.metrics === 'string' ? req.query.metrics.split(',') : undefined,
    });
    googlePage(
      res,
      `Google Business Profile · ${business.name}`,
      `
      <p>${binding ? `Paired Google listing: ${escapeHtml(binding.location)}` : 'Choose an authorized location to connect to this Chintu business.'}</p>
      ${form('accounts', session.csrf, binding ? 'Choose another location' : 'Show Google accounts')}
      ${binding ? form('reviews', session.csrf, 'View reviews') : ''}
      ${
        binding && req.query.view === 'performance' && range.success
          ? form('performance', session.csrf, 'View performance', {
              from: range.data.from,
              to: range.data.to,
              metrics: range.data.metrics.join(','),
            })
          : ''
      }
      ${binding ? form('disconnect', session.csrf, 'Disconnect Google location') : ''}
      ${ending}`,
    );
  });

  router.post('/accounts', async (req, res) => {
    const { session, business } = await requireSession(req);
    const token = readCredential(jwtSecret, session);
    const result = await googleAccounts(token, pageValue.parse(req.body.page));
    const accounts = result.accounts
      .map((account) => form('locations', session.csrf, account.title ?? account.id, { account: account.id }))
      .join('');
    googlePage(
      res,
      `Google accounts · ${business.name}`,
      `${accounts || '<p>No authorized Google accounts were returned.</p>'}
      ${result.nextPageToken ? form('accounts', session.csrf, 'More Google accounts', { page: result.nextPageToken }) : ''}`,
    );
  });

  router.post('/locations', async (req, res) => {
    const { session, business } = await requireSession(req);
    const token = readCredential(jwtSecret, session);
    const account = googleId.parse(req.body.account);
    const result = await googleLocations(token, account, pageValue.parse(req.body.page));
    const locations = (result.locations ?? [])
      .map((location) => {
        const id = googleId.safeParse(/^locations\/([^/]+)$/.exec(location.name)?.[1]);
        const address = location.storefrontAddress;
        const parts = [...(address?.addressLines ?? []), address?.locality, address?.postalCode].filter(
          Boolean,
        );
        return `<article><h2>${escapeHtml(location.title ?? location.name)}</h2>
        <p>${escapeHtml(parts.join(', '))}</p>
        ${
          id.success && isPlaceMatch(business.placeId, location.metadata?.placeId)
            ? form('pair', session.csrf, 'Pair this location', {
                account,
                location: id.data,
                choice: pairingChoice(session, account, id.data),
              })
            : '<p>This location does not match the public place on your Chintu business.</p>'
        }</article>`;
      })
      .join('');
    googlePage(
      res,
      'Authorized Google locations',
      `${locations || '<p>No authorized locations were returned.</p>'}
      ${result.nextPageToken ? form('locations', session.csrf, 'More Google locations', { account, page: result.nextPageToken }) : ''}`,
    );
  });

  router.post('/pair', async (req, res) => {
    const { session, business } = await requireSession(req);
    const token = readCredential(jwtSecret, session);
    const account = googleId.parse(req.body.account);
    const location = googleId.parse(req.body.location);
    if (!sameToken(pairingChoice(session, account, location), req.body.choice))
      throw new McpDomainError('FORBIDDEN', 'Choose the listing in this browser session before pairing.');
    const match = await googleLocation(token, { location });
    if (match.name !== `locations/${location}` || !isPlaceMatch(business.placeId, match.metadata?.placeId))
      throw new McpDomainError(
        'NOT_FOUND',
        'This location is not authorized for the selected account and Chintu business.',
      );
    const target = { account, location, version: opaque() };
    await prisma.googlePresenceBinding.upsert({
      where: { businessId: business.id },
      create: { businessId: business.id, ...target },
      update: target,
    });
    res.redirect(303, browseLink(business.id));
  });

  router.post('/reviews', async (req, res) => {
    const { session } = await requireSession(req);
    const binding = await requireBinding(session);
    const token = readCredential(jwtSecret, session);
    const result = await googleReviews(token, binding, pageValue.parse(req.body.page));
    const reviews = (result.reviews ?? [])
      .map(
        (review) => `<article>
      <h2>${escapeHtml(review.reviewer?.displayName ?? 'Google reviewer')}</h2>
      <p>${escapeHtml(review.starRating ?? '')} · Review ID: ${escapeHtml(review.reviewId)}</p>
      <p>${escapeHtml(review.comment)}</p>${review.reviewReply ? `<p>Current reply: ${escapeHtml(review.reviewReply.comment)}</p>` : ''}
      </article>`,
      )
      .join('');
    googlePage(
      res,
      'Google reviews',
      `${reviews || '<p>No reviews were returned.</p>'}
      ${result.nextPageToken ? form('reviews', session.csrf, 'More reviews', { page: result.nextPageToken }) : ''}`,
    );
  });

  router.post('/performance', async (req, res) => {
    const { session } = await requireSession(req);
    const binding = await requireBinding(session);
    const range = performanceFields.parse({
      from: req.body.from,
      to: req.body.to,
      metrics: typeof req.body.metrics === 'string' ? req.body.metrics.split(',') : undefined,
    });
    const result = await googlePerformance(readCredential(jwtSecret, session), binding, range);
    const series = (result.multiDailyMetricTimeSeries ?? []).flatMap(
      (group) => group.dailyMetricTimeSeries ?? [],
    );
    const sections = series
      .map((item) => {
        const values = (item.timeSeries?.datedValues ?? [])
          .map(
            ({ date, value }) =>
              `<tr><td>${escapeHtml([date?.year, date?.month, date?.day].join('-'))}</td><td>${escapeHtml(value ?? '—')}</td></tr>`,
          )
          .join('');
        return `<h2>${escapeHtml(item.dailyMetric)}</h2><table><thead><tr><th>Date</th><th>Google count</th></tr></thead><tbody>${values}</tbody></table>`;
      })
      .join('');
    googlePage(
      res,
      'Google performance',
      sections || '<p>No Google performance data was returned for this range.</p>',
    );
  });

  router.post('/draft/preview', async (req, res) => {
    const { session, business } = await requireSession(req);
    const draft = await activeDraft(session, req.body.id);
    const binding = await requireBinding(session);
    if (draft.status !== 'PENDING' || binding.version !== draft.binding)
      throw new McpDomainError('STALE_PREVIEW', 'This draft or Google location pairing changed.');
    const payload = draftPayload.parse(draft.payload);
    const target = await readDraftTarget(readCredential(jwtSecret, session), binding, payload);
    if (!isPlaceMatch(business.placeId, target.location.metadata?.placeId))
      throw new McpDomainError('NOT_FOUND', 'Google no longer matches this Chintu business.');
    const consent = confirmation(session.id, draft.id, target);
    googlePage(
      res,
      `Review a change for ${target.location.title ?? binding.location}`,
      `
      <p>Chintu business: ${escapeHtml(business.name)} · Google listing: ${escapeHtml(binding.location)}</p>
      ${
        target.review
          ? `<p>Review by ${escapeHtml(target.review.reviewer?.displayName ?? 'Google reviewer')}: ${escapeHtml(target.review.comment)}</p>
        <p>Current reply: ${escapeHtml(target.review.reviewReply?.comment ?? 'None')}</p>`
          : ''
      }
      <pre>${escapeHtml(JSON.stringify(payload.data, null, 2))}</pre>
      ${form('draft/publish', session.csrf, 'Approve and submit to Google', { id: draft.id, consent })}`,
    );
  });

  router.post('/draft/publish', async (req, res) => {
    const { session, business } = await requireSession(req);
    const draft = await activeDraft(session, req.body.id);
    const binding = await requireBinding(session);
    if (draft.status !== 'PENDING' || binding.version !== draft.binding)
      throw new McpDomainError('STALE_PREVIEW', 'This draft or Google location pairing changed.');
    const payload = draftPayload.parse(draft.payload);
    const token = readCredential(jwtSecret, session);
    const target = await readDraftTarget(token, binding, payload);
    if (!isPlaceMatch(business.placeId, target.location.metadata?.placeId))
      throw new McpDomainError('NOT_FOUND', 'Google no longer matches this Chintu business.');
    if (!sameToken(confirmation(session.id, draft.id, target), req.body.consent))
      throw new McpDomainError(
        'STALE_PREVIEW',
        'The current Google details changed. Review the draft again.',
      );
    const claimed = await prisma.$transaction(async (tx) => {
      const [live, activeSession, stillOwned] = await Promise.all([
        tx.googlePresenceBinding.findUnique({ where: { businessId: session.businessId } }),
        tx.googlePresenceBrowserSession.findFirst({
          where: { id: session.id, credential: session.credential, expiresAt: { gt: new Date() } },
          select: { id: true },
        }),
        tx.business.findFirst({
          where: { id: business.id, userId: session.ownerId, placeId: business.placeId },
          select: { id: true },
        }),
      ]);
      if (!live || live.version !== binding.version || !activeSession || !stillOwned) return false;
      const claim = await tx.googlePresenceDraft.updateMany({
        where: { id: draft.id, status: 'PENDING', binding: binding.version, expiresAt: { gt: new Date() } },
        data: { status: 'EXECUTING' },
      });
      return claim.count === 1;
    });
    if (!claimed) throw new McpDomainError('STALE_PREVIEW', 'This draft or Google location pairing changed.');
    let accepted: Awaited<ReturnType<typeof applyGoogleDraft>>;
    try {
      accepted = await applyGoogleDraft(token, binding, payload, target.location);
    } catch (error) {
      const rejected =
        error instanceof GoogleRequestError && error.httpStatus !== null && error.httpStatus < 500;
      await prisma.googlePresenceDraft.update({
        where: { id: draft.id },
        data: { status: rejected ? 'REJECTED' : 'UNKNOWN', completedAt: new Date() },
      });
      throw error;
    }
    await prisma.googlePresenceDraft.update({
      where: { id: draft.id },
      data: { status: accepted.status, completedAt: new Date(), providerRef: accepted.reference },
    });
    googlePage(
      res,
      'Google accepted the change',
      `
      <p>Google reference: ${escapeHtml(accepted.reference)}</p>
      <p>Google may review the change before it appears publicly.</p>`,
    );
  });

  router.use((error: unknown, _req: Request, res: Response, next: (error?: unknown) => void) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const message =
      error instanceof McpDomainError
        ? error.message
        : error instanceof z.ZodError
          ? 'Check the submitted fields and try again.'
          : 'Chintu could not complete this action.';
    const status =
      error instanceof z.ZodError
        ? 400
        : error instanceof McpDomainError && error.code === 'FORBIDDEN'
          ? 403
          : error instanceof McpDomainError && error.code === 'NOT_FOUND'
            ? 404
            : 409;
    googlePage(res, 'Google owner console', `<p>${escapeHtml(message)}</p>`, status);
  });
  return router;
}
