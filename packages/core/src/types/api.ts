/** Error body the backend sends on a failed request. */
export interface ApiErrorBody {
  error: string;
  message?: string;
  code?: string;
  details?: unknown;
}

/** Standard envelope for a single resource. */
export interface ApiResponse<T> {
  data: T;
}

/** Standard envelope for a paginated list. */
export interface PaginatedResponse<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
}

/** Common query params for list endpoints. */
export interface PaginationParams {
  page?: number;
  pageSize?: number;
}

/** `GET /api/health`. */
export interface HealthResponse {
  status: 'ok' | 'error';
  /** Deployment environment (APP_ENV): development | staging | production. */
  env?: 'development' | 'staging' | 'production';
  timestamp?: string;
  [key: string]: unknown;
}

/**
 * Best-effort human message from a failed request (axios error, Error, or anything else).
 * Structural check only, so core stays free of an axios import here.
 */
export function getApiErrorMessage(error: unknown, fallback = 'Something went wrong'): string {
  if (error && typeof error === 'object') {
    const body = (error as { response?: { data?: Partial<ApiErrorBody> } }).response?.data;
    if (body && typeof body === 'object') {
      if (typeof body.message === 'string' && body.message) return body.message;
      if (typeof body.error === 'string' && body.error) return body.error;
    }
    if (error instanceof Error && error.message) return error.message;
  }
  return fallback;
}
