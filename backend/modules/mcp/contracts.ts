/**
 * Shared MCP contract for chintu (adapted from ../d10/backend/modules/mcp/contracts.ts; generic business vocabulary).
 *
 * Every feature module contributes tools by exporting `mcpTools: McpToolDefinition[]` (and, for writes,
 * `mcpOperations: McpOperationHandler[]`) from `backend/modules/<module>/mcp-tools.ts`. The MCP core
 * (`modules/mcp/registry.ts`) aggregates them and serves them over:
 *   - remote MCP (Streamable HTTP at /mcp, OAuth bearer → principal), and
 *   - WebMCP (browser `navigator.modelContext`, via /api/mcp/session/tools with the signed-in JWT).
 * Tool handlers never trust ids from arguments for tenancy: business/user come only from the principal.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/client';

/** Built exclusively by the credential verifier (OAuth token or web session), never from tool arguments. */
export interface McpPrincipal {
  subjectUserId: string;
  businessOwnerUserId: string;
  /** OAuth client id, or 'webmcp' for the signed-in browser session. */
  clientId: string;
  /** OAuth grant id, or 'session' for WebMCP. */
  grantId: string;
  businessId: string;
  scopes: readonly string[];
  timezone: string;
  /**
   * Paid features (shared/features.ts) active for the business when the principal was built. Tools that
   * belong to a feature not listed here are hidden and refused. Undefined = no feature gating (internal
   * principals such as workflow runs); every credential verifier sets it.
   */
  features?: readonly string[];
}

export const MCP_SCOPES = {
  'biz:business:read': 'Read business profile, setup, hours, services and staff',
  'biz:business:write': 'Change business hours, services, staff and staff schedules (owner only)',
  'biz:members:manage': 'Invite and revoke team members (owner only)',
  'biz:customers:read': 'Search and read basic customer details',
  'biz:customers:write': 'Create and update customers',
  'biz:bookings:read': 'Read bookings and free slots',
  'biz:bookings:write': 'Create, reschedule and cancel bookings',
  'biz:communications:read': 'Read conversations, messages and call history',
  'biz:communications:write': 'Send messages and start calls',
  'biz:billing:read': 'Read payments, receipts and billing summaries',
  'biz:billing:write': 'Record payments and create payment links',
  'biz:website:read': 'Read the business website',
  'biz:website:write': 'Change and publish the business website',
  'biz:reports:read': 'Read operational reports',
  'biz:ai:use': 'Run the business AI assistant',
  'biz:organiser:read': 'Read scheduled reminders and tasks (Organiser) and their run log',
  'biz:organiser:write': 'Create, change, pause, delete and run scheduled reminders and tasks (Organiser)',
  'biz:guardrail:read': 'Read Guardrail Agent safety events and the live safety policy',
  'biz:gatherer:read':
    'Read the Data Gatherer onboarding checklist, persona and logged decisions, and ask it to explain itself',
  'biz:gatherer:write': 'Pause, resume or opt out of the Data Gatherer onboarding calls and messages',
} as const;
export type McpScope = keyof typeof MCP_SCOPES;
export const ALL_MCP_SCOPES = Object.keys(MCP_SCOPES) as McpScope[];

export type McpDb = PrismaClient | Prisma.TransactionClient;

export class McpDomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function requireMcpScope(principal: McpPrincipal, scope: McpScope) {
  if (!principal.scopes.includes(scope))
    throw new McpDomainError('FORBIDDEN', 'This connection does not authorize that action.');
}

/** The principal's user must own the business (owner-only tools). */
export async function requireMcpOwner(db: McpDb, principal: McpPrincipal) {
  const business = await db.business.findFirst({
    where: { id: principal.businessId, userId: principal.subjectUserId },
    select: { id: true, name: true },
  });
  if (!business) throw new McpDomainError('FORBIDDEN', 'Only the business owner can do this.');
  return business;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export type JsonObject = Record<string, unknown>;

/** JSON Schema for tool input. Must be `type: 'object'` with `additionalProperties: false`. */
export interface McpInputSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties: false;
}

export interface McpToolContext {
  prisma: PrismaClient;
  principal: McpPrincipal;
  /**
   * Create a durable prepared operation (write preview). Returns { operation_id, operation_token, preview, expires_at }.
   * The client must call `commit_operation` with that id/token to execute it. Provided by the MCP core.
   */
  prepareOperation: (input: {
    action: string;
    command: JsonObject;
    preview: JsonObject;
    idempotencyKey?: string;
  }) => Promise<JsonObject>;
}

export interface McpToolDefinition {
  name: string;
  /** Short, imperative, model-facing. Say what it returns and any boundary (e.g. "no payment card data"). */
  description: string;
  /** Primary scope (shown in catalog, used for scope challenges). */
  scope: McpScope;
  /** Additional scopes required (all must be granted). */
  requiredScopes?: McpScope[];
  ownerOnly?: boolean;
  inputSchema: McpInputSchema;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  /** Validate args yourself (zod) — the schema is advisory to clients. Return a JSON-serialisable object. */
  handler: (ctx: McpToolContext, args: JsonObject) => Promise<JsonObject>;
}

/** Executes a prepared write when `commit_operation` is called. Runs inside a transaction. */
export interface McpOperationHandler {
  /** e.g. 'APPOINTMENT_BOOK'. Unique across modules. */
  action: string;
  /** Scopes the committing principal must hold (re-checked at commit time). */
  scopes: McpScope[];
  ownerOnly?: boolean;
  execute: (
    tx: Prisma.TransactionClient,
    principal: McpPrincipal,
    command: JsonObject,
    operationId: string,
  ) => Promise<JsonObject>;
}

/** What each module's `mcp-tools.ts` exports. */
export interface McpModuleContribution {
  mcpTools: McpToolDefinition[];
  mcpOperations?: McpOperationHandler[];
}
