import type { ReactNode } from 'react';
import { Route } from 'react-router-dom';
import PublicSitePage from './PublicSitePage';
import WebsiteEditorPage from './WebsiteEditorPage';
import { getTenantSlug } from './tenant';

export { PublicSitePage, WebsiteEditorPage };
export { getTenantSlug, siteUrl, slugFromHostname } from './tenant';

/** Path fallback for business sites on the app host: `/s/:slug`. Place inside <Routes>. */
export const websitePublicRoute = <Route path="/s/:slug" element={<PublicSitePage />} />;

/** Signed-in editor. Place inside the protected AppLayout route group. */
export const websiteEditorRoute = <Route path="/website" element={<WebsiteEditorPage />} />;

/**
 * On a tenant host (`<slug>.lvh.me`, `<slug>.<VITE_APP_DOMAIN>`) render the
 * business site instead of the app; otherwise render `children` (the app's routes).
 * The host never changes at runtime, so this is decided once per page load.
 */
const tenantSlug = getTenantSlug();

export function TenantSiteGate({ children }: { children: ReactNode }) {
  if (tenantSlug) return <PublicSitePage slug={tenantSlug} />;
  return <>{children}</>;
}
