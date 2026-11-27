/**
 * Which business a request is for.
 *
 * Adapted from ../d10/backend/services/sites/tenant.ts. Chintu has no custom
 * domains, so a host is either `<slug>.<APP_DOMAIN>` (or `<slug>.lvh.me` /
 * `<slug>.localhost` in dev) or not a tenant at all.
 */

/**
 * Hostnames a business must never be able to claim as its slug.
 *
 * Slugs become `<slug>.<APP_DOMAIN>`, so a business that took `www` or `api` would
 * shadow real infrastructure. Enforced on write.
 */
// prettier-ignore
export const RESERVED_SLUGS = new Set([
  'about', 'account', 'admin', 'api', 'app', 'assets', 'auth', 'billing', 'blog',
  'business', 'businesses', 'cdn', 'clinic', 'clinics', 'contact', 'dashboard', 'demo', 'dev', 'devel',
  'developer', 'docs', 'download', 'email', 'files', 'ftp', 'grow', 'help',
  'host', 'images', 'imap', 'internal', 'invoice', 'jobs', 'lab', 'labs',
  'legal', 'login', 'logout', 'mail', 'media', 'mx', 'my', 'new', 'news', 'ns',
  'ns1', 'ns2', 'partner', 'pay', 'payment', 'pop', 'portal', 'pricing',
  'privacy', 'public', 'register', 'root', 'security', 'settings', 'setup',
  'signin', 'signup', 'site', 'sites', 'smtp', 'sso', 'staff', 'static',
  'status', 'store', 'support', 'system', 'terms', 'test', 'testing', 'upload',
  'uploads', 'user', 'users', 'vpn', 'web', 'webmail', 'website', 'www',
  // Lite-only: path segment of GET /api/sites/by-host.
  'by-host',
]);

/** Used only when no host is configured (local dev): `<slug>.lvh.me` resolves to 127.0.0.1. */
export const DEFAULT_APP_DOMAIN = 'lvh.me';

/** Dev apexes that always resolve to 127.0.0.1, so `<slug>.lvh.me:6173` works without DNS. */
const DEV_APEXES = ['lvh.me', 'localhost'];

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.trim().toLowerCase());
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Same rule as D10: 3–16 chars, lowercase letters/digits, single hyphens between. */
export function isValidSlugShape(slug: string): boolean {
  const value = slug.trim().toLowerCase();
  return value.length >= 3 && value.length <= 16 && SLUG_PATTERN.test(value);
}

/** Valid shape and not reserved: what a business is allowed to claim. */
export function isClaimableSlug(slug: string): boolean {
  return isValidSlugShape(slug) && !isReservedSlug(slug);
}

/** Strip the port and normalise case; hostnames are case-insensitive. */
export function normaliseHost(host: string | undefined): string {
  if (!host) return '';
  // IPv6 literals arrive bracketed: [::1]:3000
  const withoutBrackets = host.startsWith('[')
    ? (host.slice(1).split(']')[0] ?? '')
    : (host.split(':')[0] ?? '');
  return withoutBrackets.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * The apex business sites live under. One source of truth: APP_DOMAIN, else SITE_HOST (the Caddy host),
 * else the host of APP_URL, else lvh.me (dev). Never hardcoded, so a new domain is an env change only.
 */
export function getAppDomain(env: NodeJS.ProcessEnv = process.env): string {
  const fromUrl = (() => {
    try {
      return env.APP_URL ? new URL(env.APP_URL).hostname : '';
    } catch {
      return '';
    }
  })();
  return (
    normaliseHost(env.APP_DOMAIN) ||
    normaliseHost(env.SITE_HOST) ||
    (fromUrl && !['localhost', '127.0.0.1'].includes(fromUrl) ? normaliseHost(fromUrl) : '') ||
    DEFAULT_APP_DOMAIN
  );
}

/**
 * Resolve the business slug from a Host header, or null when the host is the
 * app itself (apex, localhost, IP) or anything that is not one label under a
 * known apex.
 */
export function resolveSlugFromHost(host: string | undefined, appDomain: string): string | null {
  const name = normaliseHost(host);
  if (!name) return null;
  const apexes = [normaliseHost(appDomain), ...DEV_APEXES].filter(Boolean);
  for (const apex of apexes) {
    if (!name.endsWith(`.${apex}`)) continue;
    const label = name.slice(0, -(apex.length + 1));
    // Only one level deep: a.b.<apex> is not a tenant (the wildcard cert does not cover it).
    if (!label || label.includes('.')) return null;
    return isClaimableSlug(label) ? label : null;
  }
  return null;
}

/** Public URL of a business's website, e.g. for the editor's "View site" link or onboarding. */
export function siteUrlFor(slug: string, appDomain: string = getAppDomain()): string {
  return DEV_APEXES.includes(appDomain) ? `http://${slug}.${appDomain}:6173` : `https://${slug}.${appDomain}`;
}
