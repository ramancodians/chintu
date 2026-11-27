/**
 * Client-side tenant detection: is this page loaded on a business's own host?
 *
 * Mirrors backend/modules/website/tenant.ts (resolveSlugFromHost). A business
 * site lives at `<slug>.<VITE_APP_DOMAIN>` (default: the dashboard's own host) and, in dev, at
 * `<slug>.lvh.me:6173` or `<slug>.localhost:6173`.
 */

// prettier-ignore
const RESERVED_SLUGS = new Set([
  'about', 'account', 'admin', 'api', 'app', 'assets', 'auth', 'billing', 'blog',
  'cdn', 'clinic', 'clinics', 'contact', 'dashboard', 'demo', 'dev', 'devel',
  'developer', 'docs', 'download', 'email', 'files', 'ftp', 'grow', 'help',
  'host', 'images', 'imap', 'internal', 'invoice', 'jobs', 'lab', 'labs',
  'legal', 'login', 'logout', 'mail', 'media', 'mx', 'my', 'new', 'news', 'ns',
  'ns1', 'ns2', 'partner', 'pay', 'payment', 'pop', 'portal', 'pricing',
  'privacy', 'public', 'register', 'root', 'security', 'settings', 'setup',
  'signin', 'signup', 'site', 'sites', 'smtp', 'sso', 'staff', 'static',
  'status', 'store', 'support', 'system', 'terms', 'test', 'testing', 'upload',
  'uploads', 'user', 'users', 'vpn', 'web', 'webmail', 'website', 'www', 'by-host',
]);

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEV_APEXES = ['lvh.me', 'localhost'];

/** Build-time VITE_APP_DOMAIN, else the host the dashboard is served from (sites are its subdomains). */
export const APP_DOMAIN: string =
  (import.meta.env.VITE_APP_DOMAIN as string | undefined)?.trim().toLowerCase() ||
  (typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '');

export function isValidSlugShape(slug: string): boolean {
  const value = slug.trim().toLowerCase();
  return value.length >= 3 && value.length <= 16 && SLUG_PATTERN.test(value);
}

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.trim().toLowerCase());
}

/** The business slug for a hostname (no port), or null when it is the app itself. */
export function slugFromHostname(hostname: string, appDomain: string = APP_DOMAIN): string | null {
  const name = hostname.trim().toLowerCase().replace(/\.$/, '');
  for (const apex of [appDomain, ...DEV_APEXES]) {
    if (!apex || !name.endsWith(`.${apex}`)) continue;
    const label = name.slice(0, -(apex.length + 1));
    if (!label || label.includes('.')) return null;
    return isValidSlugShape(label) && !isReservedSlug(label) ? label : null;
  }
  return null;
}

/** Tenant slug for the current page, or null on the dashboard host. */
export function getTenantSlug(): string | null {
  if (typeof window === 'undefined') return null;
  return slugFromHostname(window.location.hostname);
}

/** Public URL of a business site; dev keeps the current port (Vite, 6173). */
export function siteUrl(slug: string, appDomain: string = APP_DOMAIN): string {
  if (typeof window !== 'undefined') {
    const { hostname, port, protocol } = window.location;
    const devApex = DEV_APEXES.find((apex) => hostname === apex || hostname.endsWith(`.${apex}`));
    if (devApex || hostname === '127.0.0.1') {
      return `${protocol}//${slug}.${devApex ?? 'lvh.me'}${port ? `:${port}` : ''}`;
    }
  }
  return `https://${slug}.${appDomain}`;
}
