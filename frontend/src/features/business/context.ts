import { createContext, useContext } from 'react';
import {
  getIndustry,
  resolveLabels,
  type IndustryLabels,
  type IndustryTemplate,
  type ModuleId,
} from '@shared/industries';
import type { BusinessProfile } from './api';

export interface BusinessState {
  /** GET /api/business/profile; null until loaded (or when signed out / on error). */
  profile: BusinessProfile | null;
  /** User-facing words for this business (template labels + overrides). */
  labels: IndustryLabels;
  /** The business's industry template. */
  industry: IndustryTemplate;
  modules: ModuleId[];
  isLoading: boolean;
  /** True once the profile loaded and the caller has no business or has not finished onboarding. */
  needsOnboarding: boolean;
  /** Every checklist item is done. */
  setupComplete: boolean;
  refresh: () => Promise<void>;
  /** `label('customers')` → "Clients" for a salon. */
  label: (key: keyof IndustryLabels) => string;
}

export function buildBusinessState(
  profile: BusinessProfile | null,
  isLoading: boolean,
  refresh: () => Promise<void>,
): BusinessState {
  const industryId = profile?.business?.industry ?? profile?.industry ?? null;
  const industry = getIndustry(industryId);
  const labels = profile?.labels ? { ...industry.labels, ...profile.labels } : resolveLabels(industryId);
  return {
    profile,
    labels,
    industry,
    modules: profile?.modules ?? industry.modules,
    isLoading,
    needsOnboarding: !!profile && !profile.business?.onboardedAt,
    setupComplete: !!profile && Object.values(profile.checklist ?? {}).every(Boolean),
    refresh,
    label: (key) => labels[key],
  };
}

export const BusinessContext = createContext<BusinessState | null>(null);

const FALLBACK = buildBusinessState(null, false, async () => {});

/** Business profile, labels and template. Outside <BusinessProvider> it returns the generic labels. */
export function useBusiness(): BusinessState {
  return useContext(BusinessContext) ?? FALLBACK;
}
