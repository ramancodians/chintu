import type { McpModuleContribution } from '../mcp/contracts';
import { billingMcp } from './billing';
import { paymentContextMcp } from './payment-context';
import { workMcp } from './work';

export { customerPaymentActivity } from './payment-context';
export { paymentEvidence } from './billing-calculations';
export { linkedInvoices } from './invoicing';

export const salesMcp: McpModuleContribution = {
  mcpTools: [...workMcp.mcpTools, ...billingMcp.mcpTools, ...paymentContextMcp.mcpTools],
  mcpOperations: [
    ...(workMcp.mcpOperations ?? []),
    ...(billingMcp.mcpOperations ?? []),
    ...(paymentContextMcp.mcpOperations ?? []),
  ],
};
