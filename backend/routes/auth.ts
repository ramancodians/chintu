import { Router } from 'express';
import type { Request, Response } from 'express';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import type { PrismaClient } from '../lib/prisma';
import type { User, Business } from '../generated/prisma/client';
import {
  startGoogleSignIn,
  finishGoogleSignIn,
  consumeGoogleIdentity,
  GoogleSignInError,
} from '../services/google-sign-in';
import { requireUserAuth, type UserAuthedRequest } from '../middleware/user-auth';

// ── Shared user response shape ────────────────────────────────────────────────

type SanitizedBusiness = {
  id: string;
  name: string;
  /** Industry template id (shared/industries.ts). */
  industry: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  publicSlug: string | null;
  /** Null until onboarding (template → hours → services → website) has been completed. */
  onboardedAt: Date | null;
};

type SanitizedUser = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  /** Primary business (User.businessId). */
  business: SanitizedBusiness | null;
  /** Businesses this user owns. */
  businesses: SanitizedBusiness[];
};

type UserWithBusinesses = User & { business: Business | null; businesses: Business[] };

const userInclude = { business: true, businesses: { orderBy: { createdAt: 'asc' as const } } };

function sanitizeBusiness(business: Business): SanitizedBusiness {
  return {
    id: business.id,
    name: business.name,
    industry: business.industry,
    address: business.address,
    lat: business.lat,
    lng: business.lng,
    phone: business.phone,
    publicSlug: business.publicSlug,
    onboardedAt: business.onboardedAt,
  };
}

export function sanitizeUser(user: UserWithBusinesses): SanitizedUser {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    phone: user.phone,
    business: user.business ? sanitizeBusiness(user.business) : null,
    businesses: user.businesses.map(sanitizeBusiness),
  };
}

/** Split a Google display name into first/last for new accounts only. */
function splitName(name: string): { firstName: string | null; lastName: string | null } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: null, lastName: null };
  return { firstName: parts[0]!, lastName: parts.slice(1).join(' ') || null };
}

// ── Router factory ────────────────────────────────────────────────────────────

export function createAuthRouter(
  prisma: PrismaClient,
  JWT_SECRET: string,
  limiters: { authLimiter: RateLimitRequestHandler },
) {
  const router = Router();

  // GET /api/auth/me
  router.get('/me', requireUserAuth(JWT_SECRET), async (req: Request, res: Response) => {
    try {
      const { userId } = req as UserAuthedRequest;
      const user = await prisma.user.findUnique({ where: { id: userId }, include: userInclude });
      if (!user) {
        res.status(401).json({ error: 'User not found' });
        return;
      }
      res.json({ user: sanitizeUser(user) });
    } catch (err) {
      console.error('[me]', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // POST /api/auth/google/start
  router.post('/google/start', limiters.authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await startGoogleSignIn(prisma, req.body));
    } catch (error) {
      res.status(error instanceof GoogleSignInError ? error.status : 500).json({
        error: error instanceof GoogleSignInError ? error.message : 'Unable to start Google sign-in.',
      });
    }
  });

  // GET /api/auth/google/callback
  router.get('/google/callback', limiters.authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      res.redirect(
        303,
        await finishGoogleSignIn(prisma, req.query['state'], req.query['code'], Boolean(req.query['error'])),
      );
    } catch {
      res
        .status(400)
        .type('text/plain')
        .send('This Google sign-in has expired. Return to D10 Lite and try again.');
    }
  });

  // POST /api/auth/google
  router.post('/google', limiters.authLimiter, async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { email, name, avatarUrl } = await consumeGoogleIdentity(prisma, req.body, 'user');

      let isNew = false;
      let user = await prisma.user.findUnique({ where: { email }, include: userInclude });

      if (!user) {
        isNew = true;
        user = await prisma.user.create({
          data: { email, passwordHash: '', isVerified: true, isPhoneVerified: false, ...splitName(name) },
          include: userInclude,
        });
      } else if (!user.isVerified) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: { isVerified: true },
          include: userInclude,
        });
      }

      // Same payload and expiry as D10: the lite app shares D10's JWT_SECRET.
      const token = jwt.sign({ userId: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

      res.json({
        token,
        isNew,
        user: { ...sanitizeUser(user), name, avatarUrl } as SanitizedUser & {
          name: string;
          avatarUrl: string | null;
        },
      });
    } catch (err) {
      res.status(err instanceof GoogleSignInError ? err.status : 500).json({
        error: err instanceof GoogleSignInError ? err.message : 'Unable to complete Google sign-in.',
      });
    }
  });

  return router;
}
