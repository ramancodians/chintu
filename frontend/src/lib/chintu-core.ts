import { configureCore } from '@chintu/core';

export const AUTH_TOKEN_KEY = 'dn_token';
export const AUTH_USER_KEY = 'dn_user';
/** Fired on `window` when any core request comes back 401; AuthContext resets its state. */
export const UNAUTHORIZED_EVENT = 'chintu:unauthorized';

/**
 * Web adapter for @chintu/core. Imported first by main.tsx and by every src/api/*
 * module, so the adapter is configured before any client is called.
 * The base URL is empty: Vite proxies `/api` to the backend in dev.
 */
configureCore({
  getBaseUrl: () => '',
  getToken: () => localStorage.getItem(AUTH_TOKEN_KEY),
  getAppOrigin: () => (typeof window === 'undefined' ? undefined : window.location.origin),
  onUnauthorized: () => {
    if (!localStorage.getItem(AUTH_TOKEN_KEY)) return;
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(AUTH_USER_KEY);
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  },
});
