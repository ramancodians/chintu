import { createHttpClient } from '../http';

/** Authenticated client for `/api/business-profiler` (backend/modules/business-profiler). */
const client = createHttpClient({ basePath: '/api/business-profiler', auth: true });

export type BusinessProfileStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';

/** Public-data profile of a Google place. JSON fields are typed loosely; see the backend README for shapes. */
export interface BusinessProfile {
  placeId: string;
  businessId: string | null;
  status: BusinessProfileStatus;
  error: string | null;
  name: string | null;
  industry: string | null;
  category: string | null;
  description: string | null;
  address: {
    formatted: string | null;
    line1: string | null;
    locality: string | null;
    city: string | null;
    state: string | null;
    postalCode: string | null;
    country: string | null;
    countryCode: string | null;
  } | null;
  geo: { lat: number; lng: number } | null;
  phones: string[];
  emails: string[];
  website: string | null;
  socials: Record<string, string>;
  hours: { weekdayText: string[]; periods: unknown[] } | null;
  services: Array<{ name: string; sourceUrl: string }>;
  people: Array<{ name: string; role: string | null; sourceUrl: string }>;
  rating: number | null;
  reviewCount: number | null;
  establishedYear: number | null;
  businessStatus: string | null;
  googleMapsUrl: string | null;
  listings: Array<{ source: string; url: string; foundVia: string; fetched: boolean | null }>;
  photos: Array<{
    name: string;
    widthPx: number | null;
    heightPx: number | null;
    attribution: string | null;
  }>;
  sources: Array<{ url: string; kind: string; fetchedAt: string; ok: boolean; note?: string }>;
  fieldSources: Record<string, { sourceUrl: string | null; confidence: 'high' | 'medium' | 'low' }>;
  meta: Record<string, unknown>;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** `POST /api/business-profiler` — start (or return) the profile job for a Google Place ID. */
export async function startBusinessProfile(
  placeId: string,
  options: { refresh?: boolean } = {},
): Promise<{ started: boolean; profile: BusinessProfile }> {
  const { data } = await client.post<{ started: boolean; profile: BusinessProfile }>(
    '/',
    { placeId },
    { params: options.refresh ? { refresh: 'true' } : undefined },
  );
  return data;
}

/** `GET /api/business-profiler/:placeId` — current profile and status. */
export async function getBusinessProfile(placeId: string): Promise<BusinessProfile> {
  const { data } = await client.get<{ profile: BusinessProfile }>(`/${encodeURIComponent(placeId)}`);
  return data.profile;
}

export const businessProfilerApi = { startBusinessProfile, getBusinessProfile };
