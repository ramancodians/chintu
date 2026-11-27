import { z } from 'zod';
import { getIndustry, resolveLabels, type IndustryLabels } from '../../../shared/industries';
import { FEATURES, featureForTool, getFeature, type FeatureId } from '../../../shared/features';
import { resolveMcpConfig } from './config';
import {
  ALL_MCP_SCOPES,
  McpDomainError,
  type JsonObject,
  type McpModuleContribution,
  type McpOperationHandler,
  type McpPrincipal,
  type McpToolContext,
  type McpToolDefinition,
} from './contracts';

/** What core tools receive in addition to the module tool context. Provided by the executor. */
export interface McpCoreToolContext extends McpToolContext {
  commitOperation: (operationId: string, operationToken: string) => Promise<JsonObject>;
  getOperation: (operationId: string) => Promise<JsonObject>;
  /** Names of the tools this principal can see. */
  availableTools: () => string[];
}

export interface McpRegisteredTool extends McpToolDefinition {
  /** Core tool visibility override (commit/get/context): replaces the `scope`/`requiredScopes` check. */
  visibleTo?: (principal: McpPrincipal, registry: McpRegistry) => boolean;
  core?: boolean;
}

export interface McpRegistry {
  tools: McpRegisteredTool[];
  operations: Map<string, McpOperationHandler>;
  getTool(name: string): McpRegisteredTool | undefined;
}

const core = (ctx: McpToolContext) => ctx as McpCoreToolContext;

/** Business.labels is free-form JSON: keep only string overrides of known label keys. */
function labelOverrides(value: unknown): Partial<IndustryLabels> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const keys = Object.keys(getIndustry(null).labels) as (keyof IndustryLabels)[];
  const overrides: Partial<IndustryLabels> = {};
  for (const key of keys) {
    const item = (value as Record<string, unknown>)[key];
    if (typeof item === 'string' && item.trim()) overrides[key] = item.trim().slice(0, 60);
  }
  return overrides;
}

/** Paid features for get_connection_context: what is on, what can be bought, and where. */
function featureContext(principal: McpPrincipal) {
  const enabled = new Set(principal.features ?? FEATURES.map((f) => f.id));
  return {
    enabled: FEATURES.filter((f) => enabled.has(f.id)).map((f) => f.id),
    locked: FEATURES.filter((f) => !enabled.has(f.id)).map((f) => ({
      id: f.id,
      name: f.name,
      price_inr_per_month: f.priceMinor / 100,
      coming_soon: !!f.comingSoon,
    })),
    manage_url: featuresUrl(),
  };
}

export const featuresUrl = () => `${resolveMcpConfig().appUrl}/onboarding?step=3`;

/** The paid feature a tool needs that this principal's business has not bought, else null. */
export function toolFeatureLocked(tool: McpRegisteredTool, principal: McpPrincipal): FeatureId | null {
  if (tool.core || !principal.features) return null;
  const feature = featureForTool(tool.name);
  return feature && !principal.features.includes(feature) ? feature : null;
}

/** Model-facing refusal for a tool whose feature is not paid for. */
export function featureRequiredError(featureId: FeatureId) {
  const feature = getFeature(featureId)!;
  return new McpDomainError(
    'FEATURE_REQUIRED',
    feature.comingSoon
      ? `${feature.name} is coming soon.`
      : `${feature.name} is not enabled for this business. The owner can enable it for ₹${feature.priceMinor / 100}/month at ${featuresUrl()}`,
    { feature: feature.id, price_inr_per_month: feature.priceMinor / 100, manage_url: featuresUrl() },
  );
}

const commitInput = z
  .object({ operation_id: z.string().min(1).max(100), operation_token: z.string().min(1).max(200) })
  .strict();
const getInput = z.object({ operation_id: z.string().min(1).max(100) }).strict();

/** Any operation handler whose scopes the principal holds makes commit/get useful. */
function canUseOperations(principal: McpPrincipal, registry: McpRegistry) {
  for (const handler of registry.operations.values())
    if (handler.scopes.every((scope) => principal.scopes.includes(scope))) return true;
  return false;
}

export const coreMcpTools: McpRegisteredTool[] = [
  {
    name: 'get_connection_context',
    description:
      'Return the business (with its industry template, the words to use with the user — e.g. clients, stylists — and enabled modules), user, granted scopes, business timezone and the tool names available to this connection. Call first.',
    scope: 'biz:business:read',
    core: true,
    visibleTo: (principal) => principal.scopes.length > 0,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: {
      title: 'Connection context',
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (ctx) => {
      const { principal, prisma } = ctx;
      const [business, user] = await Promise.all([
        prisma.business.findUnique({
          where: { id: principal.businessId },
          select: { id: true, name: true, industry: true, labels: true },
        }),
        prisma.user.findUnique({
          where: { id: principal.subjectUserId },
          select: { id: true, email: true, firstName: true, lastName: true },
        }),
      ]);
      if (!business || !user)
        throw new McpDomainError('NOT_FOUND', 'Business access is no longer available.');
      const industry = getIndustry(business.industry);
      return {
        business: {
          id: business.id,
          name: business.name,
          industry: industry.id,
          timezone: principal.timezone,
        },
        industry: { id: industry.id, name: industry.name },
        labels: resolveLabels(industry.id, labelOverrides(business.labels)),
        modules: [...industry.modules],
        features: featureContext(principal),
        user: {
          id: user.id,
          email: user.email,
          name: [user.firstName, user.lastName].filter(Boolean).join(' ') || null,
          is_business_owner: principal.subjectUserId === principal.businessOwnerUserId,
        },
        client_id: principal.clientId,
        granted_scopes: [...principal.scopes],
        timezone: principal.timezone,
        now: new Date().toISOString(),
        tools: core(ctx).availableTools(),
      };
    },
  },
  {
    name: 'commit_operation',
    description:
      'Execute a prepared write after the user has reviewed its exact preview. Pass the operation_id and operation_token from the prepare_* tool. Committing an already executed operation returns the stored result (safe to retry).',
    scope: 'biz:business:read',
    core: true,
    visibleTo: canUseOperations,
    inputSchema: {
      type: 'object',
      properties: {
        operation_id: { type: 'string', description: 'operation_id returned by a prepare_* tool' },
        operation_token: { type: 'string', description: 'operation_token returned with the same operation' },
      },
      required: ['operation_id', 'operation_token'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Commit operation',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (ctx, args) => {
      const input = commitInput.parse(args);
      return core(ctx).commitOperation(input.operation_id, input.operation_token);
    },
  },
  {
    name: 'get_operation',
    description:
      'Return the status (pending, executed or expired), preview and result of a prepared operation. Use after a timeout instead of preparing a new one.',
    scope: 'biz:business:read',
    core: true,
    visibleTo: canUseOperations,
    inputSchema: {
      type: 'object',
      properties: { operation_id: { type: 'string' } },
      required: ['operation_id'],
      additionalProperties: false,
    },
    annotations: { title: 'Get operation', readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (ctx, args) => core(ctx).getOperation(getInput.parse(args).operation_id),
  },
];

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** Merge module contributions with the core tools, validating names, scopes and schemas. */
export function createMcpRegistry(contributions: McpModuleContribution[]): McpRegistry {
  const tools: McpRegisteredTool[] = [];
  const names = new Set<string>();
  const operations = new Map<string, McpOperationHandler>();
  const validScope = (scope: string) => (ALL_MCP_SCOPES as string[]).includes(scope);

  for (const tool of [...coreMcpTools, ...contributions.flatMap((c) => c.mcpTools as McpRegisteredTool[])]) {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`[mcp] invalid tool name "${tool.name}"`);
    if (names.has(tool.name)) throw new Error(`[mcp] duplicate tool name "${tool.name}"`);
    if (![tool.scope, ...(tool.requiredScopes ?? [])].every(validScope))
      throw new Error(`[mcp] tool "${tool.name}" uses an unknown scope`);
    if (tool.inputSchema?.type !== 'object' || tool.inputSchema.additionalProperties !== false)
      throw new Error(
        `[mcp] tool "${tool.name}" inputSchema must be an object with additionalProperties: false`,
      );
    if (!tool.core && tool.visibleTo) throw new Error(`[mcp] tool "${tool.name}" cannot override visibility`);
    names.add(tool.name);
    tools.push(tool);
  }
  for (const handler of contributions.flatMap((c) => c.mcpOperations ?? [])) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(handler.action))
      throw new Error(`[mcp] invalid operation action "${handler.action}"`);
    if (operations.has(handler.action))
      throw new Error(`[mcp] duplicate operation action "${handler.action}"`);
    if (!handler.scopes.length || !handler.scopes.every(validScope))
      throw new Error(`[mcp] operation "${handler.action}" needs known scopes`);
    operations.set(handler.action, handler);
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { tools, operations, getTool: (name) => byName.get(name) };
}

/** Scope gate used for listing and before every call (ownerOnly is also re-checked live against the DB). */
export function toolVisibleTo(
  tool: McpRegisteredTool,
  principal: McpPrincipal,
  registry: McpRegistry,
): boolean {
  if (tool.ownerOnly && principal.subjectUserId !== principal.businessOwnerUserId) return false;
  if (toolFeatureLocked(tool, principal)) return false;
  if (tool.visibleTo) return tool.visibleTo(principal, registry);
  return [tool.scope, ...(tool.requiredScopes ?? [])].every((scope) => principal.scopes.includes(scope));
}
