// Business profile + industry labels for the signed-in app.
//   App.tsx: wrap the tree in <BusinessProvider>
//   Anywhere: const { profile, labels, industry, modules, isLoading, refresh, label } = useBusiness();
export { BusinessProvider, BUSINESS_PROFILE_KEY } from './BusinessProvider';
export { useBusiness, type BusinessState } from './context';
export {
  businessApi,
  businessErrorMessage,
  type BusinessChecklist,
  type BusinessProfile,
  type BusinessSummary,
  type OnboardingInput,
  type OnboardingResult,
} from './api';
export { IndustryIcon } from './IndustryIcon';
export { CopyButton, CopyField } from './CopyButton';
export { useActiveConnections, useMcpUrl } from './mcp';
