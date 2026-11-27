import '@/lib/chintu-core';
import { createHttpClient } from '@chintu/core';
import type { IndustryLabels, ModuleId, TemplateHoursWindow, TemplateService } from '@shared/industries';

// Client for backend/modules/business onboarding + profile (docs/GENERIC_PLATFORM.md, "Onboarding contract").

const api = createHttpClient({ basePath: '/api/business', auth: true });

export interface BusinessSummary {
  id: string;
  name: string;
  industry: string;
  slug: string | null;
  phone: string | null;
  address: string | null;
  timezone: string;
  onboardedAt: string | null;
}

export interface BusinessChecklist {
  profile: boolean;
  hours: boolean;
  services: boolean;
  staff: boolean;
  website: boolean;
  assistantConnected: boolean;
}

export interface BusinessProfile {
  business: BusinessSummary | null;
  industry: string;
  labels: IndustryLabels;
  modules: ModuleId[];
  checklist: BusinessChecklist;
}

export interface OnboardingInput {
  name: string;
  industry: string;
  phone?: string;
  address?: string;
  /** Google Place ID picked on step 1; links the public business profile and knowledge base. */
  placeId?: string;
  /** Fill blanks only (from the public business profile). */
  website?: string;
  email?: string;
  timezone?: string;
  /** Weekly opening windows (ISO weekday, minutes from local midnight) — same shape as the template. */
  hours?: TemplateHoursWindow[];
  /** priceAmount in minor units (paise); omitted = price on request. */
  services?: TemplateService[];
  publishWebsite?: boolean;
}

export interface OnboardingResult {
  profile: BusinessProfile;
  website: { slug: string; url: string } | null;
}

export const businessApi = {
  profile: () => api.get<BusinessProfile>('/profile').then((r) => r.data),
  onboard: (body: OnboardingInput) => api.post<OnboardingResult>('/onboarding', body).then((r) => r.data),
};

export function businessErrorMessage(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: { error?: unknown; message?: unknown } } })?.response?.data;
  if (typeof data?.message === 'string') return data.message;
  if (typeof data?.error === 'string') return data.error;
  return fallback;
}
