import { selectedWorkspace } from '../../middleware/selected-workspace';
import { Router } from 'express';
import { hasFeature } from '../payments/features';
import type { Request, Response } from 'express';
import type { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { resolveLabels } from '../../../shared/industries';
import { resolveBusinessTimezone } from '../business/hours';
import { addLocalDays, localDateOf } from '../business/time';
import {
  UpdateSlugBody,
  UpdateWebsiteBody,
  emptyToNull,
  parseGallery,
  parseHours,
  parseLabelOverrides,
  parseServices,
} from './content';
import { getAppDomain, isReservedSlug, isValidSlugShape, resolveSlugFromHost, siteUrlFor } from './tenant';

export interface WebsiteRouterOptions {
  /** Apex sites are served under. Defaults to getAppDomain() (APP_DOMAIN / SITE_HOST / APP_URL). */
  appDomain?: string;
}

const businessSelect = {
  id: true,
  name: true,
  publicSlug: true,
  publicLogoUrl: true,
  brandColor: true,
  about: true,
  phone: true,
  address: true,
  email: true,
  website: true,
  lat: true,
  lng: true,
  industry: true,
  labels: true,
} as const;

type BusinessRow = Prisma.BusinessGetPayload<{ select: typeof businessSelect }>;
type WebsiteRow = Prisma.BusinessWebsiteGetPayload<object>;

function toContent(site: WebsiteRow | null) {
  return {
    published: site?.published ?? false,
    publishedAt: site?.publishedAt ?? null,
    headline: site?.headline ?? null,
    tagline: site?.tagline ?? null,
    services: parseServices(site?.services),
    hours: parseHours(site?.hours),
    gallery: parseGallery(site?.gallery),
  };
}

function toBusiness(business: BusinessRow) {
  return {
    name: business.name,
    logoUrl: business.publicLogoUrl,
    brandColor: business.brandColor,
    about: business.about,
    phone: business.phone,
    address: business.address,
    email: business.email,
    website: business.website,
    lat: business.lat,
    lng: business.lng,
    industry: business.industry,
    labels: resolveLabels(business.industry, parseLabelOverrides(business.labels)),
  };
}

/** The business's active services (Service table), as shown on the public site. */
async function loadCatalog(prisma: PrismaClient, businessId: string) {
  return prisma.service.findMany({
    where: { businessId, active: true },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      name: true,
      description: true,
      durationMinutes: true,
      priceAmount: true,
      currency: true,
    },
  });
}

async function findPublishedSite(prisma: PrismaClient, slug: string) {
  const business = await prisma.business.findUnique({ where: { publicSlug: slug }, select: businessSelect });
  if (!business) return null;
  const site = await prisma.businessWebsite.findUnique({ where: { businessId: business.id } });
  if (!site?.published) return null;
  const content: Partial<ReturnType<typeof toContent>> = toContent(site);
  delete content.published;
  // The business's active Service rows are what the site lists; the free-form `services` JSON
  // edited on the website page is the fallback for a business with none.
  const timezone = await resolveBusinessTimezone(prisma, business.id);
  const today = localDateOf(new Date(), timezone);
  const [catalog, specialHours] = await Promise.all([
    loadCatalog(prisma, business.id),
    prisma.businessSpecialHours.findMany({
      where: { businessId: business.id, localDate: { gte: today, lte: addLocalDays(today, 30) } },
      select: { localDate: true, windows: true, notice: true },
      orderBy: { localDate: 'asc' },
    }),
  ]);
  const services = catalog.length
    ? catalog.map(({ name, description, durationMinutes, priceAmount, currency }) => ({
        name,
        description: description ?? undefined,
        durationMinutes,
        priceAmount,
        currency,
      }))
    : content.services;
  return { slug, ...toBusiness(business), ...content, services, specialHours };
}

/**
 * Public, unauthenticated. Mount at /api/sites.
 *   GET /api/sites/by-host — resolves the slug from X-Forwarded-Host / Host
 *   GET /api/sites/:slug   — published site data, 404 when unknown or unpublished
 */
export function createWebsitePublicRouter(prisma: PrismaClient, options: WebsiteRouterOptions = {}): Router {
  const router = Router();
  const appDomain = options.appDomain ?? getAppDomain();

  async function send(res: Response, slug: string | null) {
    if (!slug || !isValidSlugShape(slug)) {
      res.status(404).json({ error: 'Site not found' });
      return;
    }
    const site = await findPublishedSite(prisma, slug);
    if (!site) {
      res.status(404).json({ error: 'Site not found' });
      return;
    }
    // Short cache so publishing feels immediate; Vary so one business is never served for another.
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.setHeader('Vary', 'Host, X-Forwarded-Host');
    res.json({ site });
  }

  // Declared before /:slug: "by-host" is a valid slug shape (and reserved for this reason).
  router.get('/by-host', async (req: Request, res: Response) => {
    // Behind a proxy (Vite in dev, Caddy in prod) the original host is in X-Forwarded-Host.
    // Trusting it is harmless here: it only selects which public site to read.
    const forwarded = req.headers['x-forwarded-host'];
    const host =
      (typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined) || req.headers.host;
    await send(res, resolveSlugFromHost(host, appDomain));
  });

  router.get('/:slug', async (req: Request, res: Response) => {
    await send(res, String(req.params['slug'] ?? '').toLowerCase());
  });

  return router;
}

/**
 * Business-side editor API, scoped to the caller's primary business (User.businessId). Mount at /api/website.
 *   GET /api/website       — content + slug + public URL
 *   PUT /api/website       — update content / publish toggle
 *   PUT /api/website/slug  — claim or change Business.publicSlug
 */
export function createWebsiteAdminRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  options: WebsiteRouterOptions = {},
): Router {
  const router = Router();
  const appDomain = options.appDomain ?? getAppDomain();
  router.use(requireUserAuth(jwtSecret));

  /** The caller's primary business (User.businessId), else the oldest business they own. */
  async function resolveBusiness(req: Request, res: Response): Promise<BusinessRow | null> {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    const business = user?.businessId
      ? await prisma.business.findUnique({ where: { id: user.businessId }, select: businessSelect })
      : await prisma.business.findFirst({
          where: { userId },
          orderBy: { createdAt: 'asc' },
          select: businessSelect,
        });
    if (!business) {
      res.status(403).json({ error: 'Create a business before setting up its website.' });
      return null;
    }
    if (!selectedWorkspace(req, res, business.id)) return null;
    return business;
  }

  async function payload(business: BusinessRow, site: WebsiteRow | null) {
    return {
      slug: business.publicSlug,
      url: business.publicSlug ? siteUrlFor(business.publicSlug, appDomain) : null,
      appDomain,
      business: toBusiness(business),
      website: toContent(site),
      catalog: await loadCatalog(prisma, business.id),
    };
  }

  router.get('/', async (req: Request, res: Response) => {
    const business = await resolveBusiness(req, res);
    if (!business) return;
    const site = await prisma.businessWebsite.findUnique({ where: { businessId: business.id } });
    res.json(await payload(business, site));
  });

  router.put('/', async (req: Request, res: Response) => {
    const parsed = UpdateWebsiteBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Check the highlighted fields.', issues: parsed.error.issues });
      return;
    }
    const business = await resolveBusiness(req, res);
    if (!business) return;
    const body = parsed.data;

    // The slug IS the hostname, so there is nothing to publish to without one (same rule as D10).
    if (body.published && (!business.publicSlug || isReservedSlug(business.publicSlug))) {
      res.status(409).json({ code: 'SLUG_REQUIRED', error: 'Choose a web address before publishing.' });
      return;
    }

    const existing = await prisma.businessWebsite.findUnique({ where: { businessId: business.id } });
    // Publishing is the paid Website feature (onboarding checkout); edits and unpublishing stay free.
    if (body.published && !existing?.published && !(await hasFeature(prisma, business.id, 'website'))) {
      res.status(402).json({ code: 'FEATURE_REQUIRED', error: 'Enable the Website feature to publish.' });
      return;
    }
    const data = {
      published: body.published,
      // First publish (or re-publish after unpublishing) stamps publishedAt.
      publishedAt: body.published && !existing?.published ? new Date() : undefined,
      headline: emptyToNull(body.headline),
      tagline: emptyToNull(body.tagline),
      services: body.services as Prisma.InputJsonValue | undefined,
      hours: body.hours as Prisma.InputJsonValue | undefined,
      gallery: body.gallery as Prisma.InputJsonValue | undefined,
    };

    const [site, updatedBusiness] = await prisma.$transaction([
      prisma.businessWebsite.upsert({
        where: { businessId: business.id },
        create: { businessId: business.id, ...data },
        update: data,
      }),
      prisma.business.update({
        where: { id: business.id },
        data: {
          about: emptyToNull(body.about),
          brandColor: emptyToNull(body.brandColor),
          publicLogoUrl: emptyToNull(body.publicLogoUrl),
        },
        select: businessSelect,
      }),
    ]);
    res.json(await payload(updatedBusiness, site));
  });

  router.put('/slug', async (req: Request, res: Response) => {
    const parsed = UpdateSlugBody.safeParse(req.body);
    const slug = parsed.success ? parsed.data.slug : '';
    if (!isValidSlugShape(slug)) {
      res.status(400).json({
        code: 'SLUG_INVALID',
        error: 'Use 3–16 lowercase letters, numbers or single hyphens.',
      });
      return;
    }
    if (isReservedSlug(slug)) {
      res.status(400).json({ code: 'SLUG_RESERVED', error: 'That address is reserved. Try another.' });
      return;
    }
    const business = await resolveBusiness(req, res);
    if (!business) return;

    const taken = await prisma.business.findFirst({
      where: { publicSlug: slug, NOT: { id: business.id } },
      select: { id: true },
    });
    if (taken) {
      res
        .status(409)
        .json({ code: 'SLUG_TAKEN', error: 'That address is already used by another business.' });
      return;
    }
    try {
      const updated = await prisma.business.update({
        where: { id: business.id },
        data: { publicSlug: slug },
        select: businessSelect,
      });
      const site = await prisma.businessWebsite.findUnique({ where: { businessId: business.id } });
      res.json(await payload(updated, site));
    } catch (error) {
      // The preflight covers the common case; this covers a race with another business.
      if ((error as { code?: string } | null)?.code === 'P2002') {
        res
          .status(409)
          .json({ code: 'SLUG_TAKEN', error: 'That address is already used by another business.' });
        return;
      }
      throw error;
    }
  });

  return router;
}
