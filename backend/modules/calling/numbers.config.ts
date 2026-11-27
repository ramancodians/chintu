import { resolveMcpConfig } from '../mcp/config';

// Release is operated separately from new rentals.
export const LIVE_NUMBER_RELEASES = false;

/** D10 rents only Indian voice numbers of type "fixed" (livekit-plivo-provisioner.ts). */
export const DEFAULT_NUMBER_COUNTRY = 'IN';
export const DEFAULT_NUMBER_TYPE = 'fixed' as const;
export const NUMBER_SEARCH_LIMIT = 20;

/**
 * Businesses whose numbers are rented under D10's own (company) Plivo compliance registration.
 * `D10_LITE_PLIVO_COMPANY_BUSINESS_IDS` is a comma-separated list of business ids, or `*` to register
 * every business's number under the company name (the current product decision).
 */
export function isCompanyNumberBusiness(businessId: string, env: NodeJS.ProcessEnv = process.env) {
  return (env.D10_LITE_PLIVO_COMPANY_BUSINESS_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .some((id) => id === '*' || (id !== '' && id === businessId));
}

export function companyNumberConfig(env: NodeJS.ProcessEnv) {
  const complianceApplicationId = env.D10_LITE_PLIVO_COMPANY_COMPLIANCE_ID?.trim().toLowerCase();
  const appId = env.PLIVO_APP_ID?.trim();
  if (
    !complianceApplicationId ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(complianceApplicationId) ||
    !appId ||
    !/^\d+$/.test(appId)
  )
    return null;
  try {
    const { baseUrl } = resolveMcpConfig(env);
    if (!baseUrl.startsWith('https://')) return null;
    return { complianceApplicationId, appId, answerUrl: `${baseUrl}/api/calls/ivr/answer` };
  } catch {
    return null;
  }
}
