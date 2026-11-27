import type { McpModuleContribution } from '../mcp/contracts';
import { briefingTools } from './briefing';
import { commerceMcp } from './commerce';
import { customerBookingMcp } from './customer-bookings';
import { fieldOperationsMcp } from './field-operations';
import { marketingMcp } from './marketing';
import { membershipsMcp } from './memberships';
import { campaignResultsTool, reportTools } from './reports';

export { startOwnerMarketingWorker } from './marketing';

const contributions = [customerBookingMcp, fieldOperationsMcp, commerceMcp, membershipsMcp, marketingMcp];

export const ownerMcp: McpModuleContribution = {
  mcpTools: [
    ...briefingTools,
    ...reportTools,
    campaignResultsTool,
    ...contributions.flatMap((contribution) => contribution.mcpTools),
  ],
  mcpOperations: contributions.flatMap((contribution) => contribution.mcpOperations ?? []),
};
