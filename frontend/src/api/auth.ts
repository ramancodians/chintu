import '@/lib/chintu-core';
import { createHttpClient } from '@chintu/core';

const api = createHttpClient({ basePath: '/api/auth', auth: true });

/** The caller's business as returned by `sanitizeUser` (`/api/auth/me`). */
export interface Business {
  id: string;
  name: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  /** Industry template id (`shared/industries.ts`), e.g. `salon`. */
  industry: string | null;
  publicSlug: string | null;
  /** ISO-8601 time onboarding finished, or null while it is still pending. */
  onboardedAt: string | null;
}

export interface AuthUser {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  business: Business | null;
  businesses: Business[];
  name?: string | null;
  avatarUrl?: string | null;
}

export const authApi = {
  startGoogle: (data: { codeChallenge: string; returnUrl: string; purpose: 'user' }) =>
    api.post<{ url: string }>('/google/start', data).then((r) => r.data),

  /** Exchanges the device-bound single-use handoff from /auth/callback for a session. */
  loginWithGoogle: (handoff: { code: string; codeVerifier: string }) =>
    api.post<{ token: string; isNew: boolean; user: AuthUser }>('/google', handoff).then((r) => r.data),

  me: () => api.get<{ user: AuthUser }>('/me').then((r) => r.data),
};
