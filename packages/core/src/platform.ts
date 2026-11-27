/**
 * Host adapter. `@chintu/core` never touches browser globals, web storage or
 * bundler env vars; the host app supplies these at boot through
 * `configureCore()` before any API client is called.
 *
 * Web: e.g. frontend/src/lib/chintu-core.ts (session token from web storage + VITE_BACKEND_URL).
 */
export interface CorePlatform {
  /** Backend origin, e.g. `https://app.example.com`. Read on every request. */
  getBaseUrl(): string;
  /** The signed-in session's bearer JWT (`dn_token`), or null when signed out. */
  getToken(): string | null | undefined | Promise<string | null | undefined>;
  /**
   * Origin the app itself is served from (web: the page origin).
   * Resolves a relative base URL and builds shareable links. Optional for non-web hosts.
   */
  getAppOrigin?(): string | undefined;
  /** Called when any core request fails with HTTP 401. The error is still thrown. */
  onUnauthorized?(error: unknown): void;
}

let platform: CorePlatform | null = null;

export function configureCore(next: CorePlatform): void {
  platform = next;
}

/** The configured adapter, or null before `configureCore()` ran. */
export function peekPlatform(): CorePlatform | null {
  return platform;
}

export function getPlatform(): CorePlatform {
  if (!platform) {
    throw new Error('@chintu/core: configureCore() must run before any API client is used.');
  }
  return platform;
}

/** Backend origin for building absolute URLs. */
export function apiBase(): string {
  return getPlatform().getBaseUrl();
}

/** The app's own origin, when the host has one. */
export function appOrigin(): string | undefined {
  return getPlatform().getAppOrigin?.();
}

export async function getToken(): Promise<string | null> {
  return (await getPlatform().getToken()) ?? null;
}
