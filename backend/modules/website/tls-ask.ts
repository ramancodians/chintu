import { Router } from 'express';
import type { Request, Response } from 'express';
import type { PrismaClient } from '../../lib/prisma';
import { getAppDomain, isClaimableSlug, normaliseHost } from './tenant';

/**
 * Caddy on-demand TLS "ask" endpoint. Mount at /api/internal/tls-ask.
 *
 *   GET /api/internal/tls-ask?domain=<name> → 200 when Caddy may issue a certificate for <name>, else 404.
 *
 * Allowed: the main host (SITE_HOST / APP_DOMAIN) and `<slug>.<host>` where <slug> is a business with a
 * published website. Read-only, one indexed lookup. Caddy calls it over the docker network; the public
 * Caddy sites refuse /api/internal/* so it is not reachable from outside.
 */
export function createTlsAskRouter(prisma: PrismaClient, options: { appDomain?: string } = {}): Router {
  const router = Router();
  const apex = normaliseHost(options.appDomain ?? getAppDomain());

  router.get('/', async (req: Request, res: Response) => {
    const domain = normaliseHost(typeof req.query['domain'] === 'string' ? req.query['domain'] : '');
    res.setHeader('Cache-Control', 'no-store');
    if (!domain || !apex || domain.length > 253) return void res.status(404).end();
    if (domain === apex) return void res.status(200).end();
    if (!domain.endsWith(`.${apex}`)) return void res.status(404).end();
    const slug = domain.slice(0, -(apex.length + 1));
    if (!slug || slug.includes('.') || !isClaimableSlug(slug)) return void res.status(404).end();
    try {
      const business = await prisma.business.findUnique({
        where: { publicSlug: slug },
        select: { id: true },
      });
      const site = business
        ? await prisma.businessWebsite.findUnique({
            where: { businessId: business.id },
            select: { published: true },
          })
        : null;
      res.status(site?.published ? 200 : 404).end();
    } catch (error) {
      console.error('[tls-ask] lookup failed', error);
      res.status(404).end();
    }
  });

  return router;
}
