# modules/website — business public website

Each business gets a simple public, customer-facing page at `<slug>.<APP_DOMAIN>` (and the path fallback
`/s/:slug`). The SPA renders the page; this module serves its data and the business-side editor API.

Chintu scope: no custom domains (no `ClinicCustomDomain`, Caddy on-demand TLS or DNS verification), no
draft/published content split (one `published` flag), no server-rendered HTML templates, no public booking
(the site shows a "Call us" CTA instead).

## How it maps to D10

| D10                                                                   | here                                                          |
| --------------------------------------------------------------------- | ------------------------------------------------------------- |
| `backend/services/sites/tenant.ts` (`isValidSlugShape`, reserved set) | `tenant.ts` (same rules; custom-domain branch dropped)        |
| `backend/middleware/tenant-site.ts` (Host → site, SSR)                | `GET /api/sites/by-host` + frontend `features/website/tenant` |
| `backend/services/sites/content.ts` (typed blocks, zod)               | `content.ts` (flat fields: services / hours / gallery)        |
| `backend/services/sites/site-service.ts` `findPublishedSite`          | `router.ts` `findPublishedSite`                               |
| `backend/routes/business-site.ts` `GET/PUT /api/businesses/:id/site`  | `GET/PUT /api/website` (caller's primary business)            |
| `backend/routes/grow.ts` slug claim (`PUBLIC_SLUG_TAKEN`, P2002)      | `PUT /api/website/slug`                                       |
| `ClinicSite` model                                                    | `BusinessWebsite` (`prisma/schema/website.prisma`)            |
| `ClinicCustomDomain`, `render.ts`, `/site-assets`                     | dropped                                                       |

## API

Public (`createWebsitePublicRouter(prisma)`, mount at `/api/sites`):

- `GET /api/sites/:slug` → `{ site }`; 404 if unknown or unpublished. `site` = `{ slug, name, logoUrl, brandColor,
about, phone, address, email, website, lat, lng, industry, labels, publishedAt, headline, tagline, services, hours,
gallery }`. `labels` is the industry template's words (`shared/industries.ts` `resolveLabels` + `Business.labels`
  overrides). `services` is the business's active `Service` rows (by `sortOrder`) as
  `{ name, description?, durationMinutes, priceAmount (minor units, null = on request), currency }`, or, when it has
  none, the free-form `{ name, description? }` list edited on the website page.
- `GET /api/sites/by-host` → same, slug taken from `X-Forwarded-Host` or `Host` (`<slug>.<APP_DOMAIN>`,
  `<slug>.lvh.me`, `<slug>.localhost`). In dev the Vite proxy rewrites Host (`changeOrigin`), so the SPA resolves
  the slug client-side and calls `/api/sites/:slug`.

Admin (`createWebsiteAdminRouter(prisma, jwtSecret)`, mount at `/api/website`, `requireUserAuth`):

- `GET /api/website` → `{ slug, url, appDomain, business, website, catalog }` (`business` includes `industry` and
  `labels`; `website.services` is the editable free-form list; `catalog` is the active `Service` rows). The business
  is the caller's `User.businessId`, else the oldest business they own.
- `PUT /api/website` → partial update of `published`, `headline`, `tagline`, `services`, `hours`, `gallery`, and
  Business `about`, `brandColor`, `publicLogoUrl`. Publishing without a slug → 409 `SLUG_REQUIRED`.
- `PUT /api/website/slug` `{ slug }` → 400 `SLUG_INVALID` / `SLUG_RESERVED`, 409 `SLUG_TAKEN`.

Slugs: 3–16 chars, `[a-z0-9]` with single hyphens, not in `RESERVED_SLUGS`.

## Env vars

| Var               | Default                                    | Notes                                                            |
| ----------------- | ------------------------------------------ | ---------------------------------------------------------------- |
| `APP_DOMAIN`      | `SITE_HOST`, then `APP_URL` host, `lvh.me` | Apex sites are served under. `lvh.me` / `localhost` always work. |
| `VITE_APP_DOMAIN` | the dashboard's own host                   | Frontend copy, used for tenant-host detection and "View site".   |

Caddy's on-demand TLS asks `GET /api/internal/tls-ask?domain=` (`tls-ask.ts`): 200 for the main host or a
published business's `<slug>.<host>`, 404 otherwise. Caddy refuses `/api/internal/*` from the public internet.
