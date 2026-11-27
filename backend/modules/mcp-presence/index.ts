import type { McpModuleContribution } from '../mcp/contracts';
import { googlePresence } from './google';
import { localPresence } from './local';
import { websitePresence } from './website';

export { getBusinessReviewLink } from './local';
export { createGooglePresenceRouter } from './router';
export { createWebsiteInquiryRouter } from './website';

const contributions = [localPresence, googlePresence, websitePresence];
export const presenceMcp: McpModuleContribution = {
  mcpTools: contributions.flatMap(({ mcpTools }) => mcpTools),
  mcpOperations: contributions.flatMap(({ mcpOperations }) => mcpOperations ?? []),
};
