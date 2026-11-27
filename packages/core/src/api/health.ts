import { createHttpClient } from '../http';
import type { HealthResponse } from '../types';

/** Unauthenticated client rooted at the backend's `/api`. */
const client = createHttpClient({ basePath: '/api' });

/** `GET /api/health` — liveness probe for the backend. */
export async function getHealth(): Promise<HealthResponse> {
  const { data } = await client.get<HealthResponse>('/health');
  return data;
}

export const healthApi = { getHealth };
