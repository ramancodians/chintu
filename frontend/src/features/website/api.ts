import '@/lib/chintu-core';
import { createHttpClient } from '@chintu/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import type { IndustryLabels } from '@shared/industries';

const publicApi = createHttpClient({ basePath: '/api/sites' });
const websiteEngagementApi = createHttpClient({ basePath: '/api/website-engagement' });
const adminApi = createHttpClient({ basePath: '/api', auth: true });

/** A hand-written service card (legacy website JSON list, edited on the Website page). */
export interface ServiceItem {
  name: string;
  description?: string;
}

/** A service from the business's catalog, as included in the public site payload. */
export interface CatalogService {
  name: string;
  description?: string | null;
  durationMinutes?: number | null;
  /** Minor units (paise); null/absent means "price on request". */
  priceAmount?: number | null;
  currency?: string | null;
}
export interface HoursItem {
  days: string;
  time: string;
}
export interface GalleryItem {
  url: string;
  alt?: string;
}

export interface BusinessIdentity {
  name: string;
  logoUrl: string | null;
  brandColor: string | null;
  about: string | null;
  phone: string | null;
  address: string | null;
  email: string | null;
  website: string | null;
  lat: number | null;
  lng: number | null;
}

export interface WebsiteContent {
  published: boolean;
  publishedAt: string | null;
  headline: string | null;
  tagline: string | null;
  services: ServiceItem[];
  hours: HoursItem[];
  gallery: GalleryItem[];
}

export type PublicSite = BusinessIdentity &
  Omit<WebsiteContent, 'published' | 'services'> & {
    slug: string;
    /** Catalog services when the business has any, otherwise the legacy hand-written list. */
    services: Array<CatalogService | ServiceItem>;
    /** Industry template id, when the API includes it. */
    industry?: string | null;
    /** Per-business label overrides, when the API includes them. */
    labels?: Partial<IndustryLabels> | null;
    specialHours?: Array<{
      localDate: string;
      windows: Array<{ start_minute: number; end_minute: number }>;
      notice: string | null;
    }>;
  };

export interface WebsiteCallToAction {
  kind: 'CALL' | 'WHATSAPP' | 'INQUIRY' | 'BOOKING_REQUEST';
  label: string;
  href: string | null;
}

export interface WebsiteInquiryInput {
  name: string;
  contact: string;
  message: string;
  requested_date?: string;
  campaign?: string;
}

export interface WebsiteSettings {
  slug: string | null;
  url: string | null;
  appDomain: string;
  business: BusinessIdentity;
  website: WebsiteContent;
}

export interface UpdateWebsiteInput {
  published?: boolean;
  headline?: string | null;
  tagline?: string | null;
  services?: ServiceItem[];
  hours?: HoursItem[];
  gallery?: GalleryItem[];
  about?: string | null;
  brandColor?: string | null;
  publicLogoUrl?: string | null;
}

export const websiteApi = {
  publicSite: (slug: string) => publicApi.get<{ site: PublicSite }>(`/${slug}`).then((r) => r.data.site),
  get: () => adminApi.get<WebsiteSettings>('/website').then((r) => r.data),
  update: (input: UpdateWebsiteInput) => adminApi.put<WebsiteSettings>('/website', input).then((r) => r.data),
  updateSlug: (slug: string) => adminApi.put<WebsiteSettings>('/website/slug', { slug }).then((r) => r.data),
};

/** Server error message, if the API sent one. */
export function apiErrorMessage(
  error: unknown,
  fallback = 'Something went wrong. Please try again.',
): string {
  if (axios.isAxiosError(error)) {
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if (typeof message === 'string') return message;
  }
  return fallback;
}

export function isNotFound(error: unknown): boolean {
  return axios.isAxiosError(error) && error.response?.status === 404;
}

export function usePublicSite(slug: string | undefined) {
  return useQuery({
    queryKey: ['website', 'public', slug],
    queryFn: () => websiteApi.publicSite(slug!),
    enabled: Boolean(slug),
    retry: (count, error) => !isNotFound(error) && count < 1,
    refetchOnWindowFocus: false,
  });
}

export function usePublicWebsiteCallToAction(slug: string) {
  return useQuery({
    queryKey: ['website', 'public', slug, 'cta'],
    queryFn: () =>
      websiteEngagementApi.get<{ cta: WebsiteCallToAction | null }>(`/${slug}/cta`).then((r) => r.data.cta),
    retry: false,
  });
}

export function useSubmitWebsiteInquiry(slug: string) {
  return useMutation({
    mutationFn: (input: WebsiteInquiryInput) => websiteEngagementApi.post(`/${slug}/inquiries`, input),
  });
}

const settingsKey = ['website', 'settings'] as const;

export function useWebsiteSettings() {
  return useQuery({ queryKey: settingsKey, queryFn: websiteApi.get, refetchOnWindowFocus: false });
}

export function useUpdateWebsite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: websiteApi.update,
    onSuccess: (data) => qc.setQueryData(settingsKey, data),
  });
}

export function useUpdateSlug() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: websiteApi.updateSlug,
    onSuccess: (data) => qc.setQueryData(settingsKey, data),
  });
}
