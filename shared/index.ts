/** Product name shown in the UI and reported by the API. */
export const APP_NAME = 'D10 Lite';

/** Body of `GET /api/health`. */
export interface HealthResponse {
  status: 'ok' | 'error';
  /** ISO-8601 server time. */
  timestamp?: string;
  [key: string]: unknown;
}
