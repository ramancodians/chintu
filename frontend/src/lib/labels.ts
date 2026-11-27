import { getIndustry, resolveLabels, type IndustryLabels, type IndustryTemplate } from '@shared/industries';
import { useAuth } from '@/contexts/AuthContext';

/**
 * Industry words for the signed-in user's business ("Clients", "Stylists"…), from the template in
 * `shared/industries.ts`. Falls back to the generic template before onboarding.
 */
export function useIndustryLabels(): IndustryLabels {
  const { user } = useAuth();
  return resolveLabels(user?.business?.industry);
}

/** The industry template of the signed-in user's business. */
export function useIndustryTemplate(): IndustryTemplate {
  const { user } = useAuth();
  return getIndustry(user?.business?.industry);
}

/** Lower-cases a label for use mid-sentence ("Clients" → "clients"). */
export function lower(label: string): string {
  return label.toLowerCase();
}
