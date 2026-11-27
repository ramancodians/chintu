import axios, { type AxiosInstance } from 'axios';
import { apiBase, getToken, peekPlatform } from './platform';

export interface HttpClientOptions {
  /**
   * Path under the backend origin, e.g. `/api/auth`. When set, requests use
   * relative URLs and the base is resolved from the adapter on every request.
   * When omitted, callers pass absolute URLs (built with `apiBase()`).
   */
  basePath?: string;
  /**
   * Attach `Authorization: Bearer <token>` from the adapter's `getToken()` on
   * every request that has a token (overriding any header the call passed).
   */
  auth?: boolean;
}

export function createHttpClient(options: HttpClientOptions = {}): AxiosInstance {
  const { basePath, auth = false } = options;
  const client = axios.create();

  if (basePath !== undefined || auth) {
    client.interceptors.request.use(async (config) => {
      if (basePath !== undefined) config.baseURL = apiBase() + basePath;
      if (auth) {
        const token = await getToken();
        if (token) config.headers.Authorization = `Bearer ${token}`;
      }
      return config;
    });
  }

  client.interceptors.response.use(undefined, (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      peekPlatform()?.onUnauthorized?.(error);
    }
    return Promise.reject(error);
  });

  return client;
}

/**
 * The plain client: no base URL, no automatic auth. For the clients whose
 * functions take the token explicitly and build absolute URLs.
 */
export const http = createHttpClient();

/**
 * `{ Authorization: 'Bearer <token>' }` from the adapter. Always sent, even
 * signed out (`'Bearer '`), matching the clients that read the token inline.
 */
export async function bearerHeaders(): Promise<{ Authorization: string }> {
  return { Authorization: `Bearer ${(await getToken()) || ''}` };
}
