import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { McpDomainError, requireMcpOwner, type JsonObject, type McpPrincipal } from './contracts';
import { McpOperationService } from './operations';
import {
  featureRequiredError,
  toolFeatureLocked,
  toolVisibleTo,
  type McpCoreToolContext, type McpRegisteredTool, type McpRegistry } from './registry';

export interface McpPublicError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** Never leak internals: domain errors pass through, everything else maps to a stable code (from D10). */
export function publicError(error: unknown): McpPublicError {
  if (error instanceof McpDomainError)
    return { code: error.code, message: error.message, details: error.details };
  if (error instanceof ZodError)
    return {
      code: 'INVALID_ARGUMENT',
      message: 'Check the supplied fields against the tool schema.',
      details: {
        issues: error.issues
          .slice(0, 10)
          .map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      },
    };
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  if (code === 'P2034' || code === 'P2002' || code === 'P2004') {
    return {
      code: 'CONFLICT',
      message: 'The record changed during this request. Check the operation result, then refresh and retry.',
    };
  }
  return {
    code: 'TEMPORARILY_UNAVAILABLE',
    message:
      'D10 Lite could not complete this request. For a write, check get_operation before retrying. Give support the receipt ID.',
  };
}

export type McpCallOutcome =
  | { ok: true; result: JsonObject; receiptId: string }
  | { ok: false; error: McpPublicError; receiptId: string };

/**
 * Shared tool runtime for remote MCP (/mcp) and WebMCP (/api/mcp/session): scope gate, live ownerOnly
 * check, audit events (no arguments or results are stored) and the prepare/commit operation service.
 */
export function createMcpExecutor(prisma: PrismaClient, secret: string, registry: McpRegistry) {
  const operations = new McpOperationService(prisma, secret, registry.operations);

  const listTools = (principal: McpPrincipal): McpRegisteredTool[] =>
    registry.tools.filter((tool) => toolVisibleTo(tool, principal, registry));

  async function run(
    principal: McpPrincipal,
    tool: McpRegisteredTool,
    args: JsonObject,
  ): Promise<JsonObject> {
    if (!toolVisibleTo(tool, principal, registry))
      throw new McpDomainError('FORBIDDEN', 'This connection does not authorize that tool.');
    if (tool.ownerOnly) await requireMcpOwner(prisma, principal);
    const ctx: McpCoreToolContext = {
      prisma,
      principal,
      prepareOperation: (input) => operations.prepare(principal, input),
      commitOperation: (id, token) => operations.commit(principal, id, token),
      getOperation: (id) => operations.get(principal, id),
      availableTools: () => listTools(principal).map((item) => item.name),
    };
    return tool.handler(ctx, args);
  }

  async function callTool(principal: McpPrincipal, name: string, args: unknown): Promise<McpCallOutcome> {
    const receiptId = randomUUID();
    const tool = registry.getTool(name);
    // A tool the connection could use but whose paid feature is off: say how to enable it.
    const locked = tool ? toolFeatureLocked(tool, principal) : null;
    if (tool && locked && toolVisibleTo(tool, { ...principal, features: undefined }, registry))
      return { ok: false, receiptId, error: publicError(featureRequiredError(locked)) };
    if (!tool || !toolVisibleTo(tool, principal, registry)) {
      return {
        ok: false,
        receiptId,
        error: { code: 'TOOL_NOT_FOUND', message: `Tool ${name} is not available to this connection.` },
      };
    }
    const started = Date.now();
    let recorded = false;
    let outcome = 'ERROR';
    let errorCode: string | null = null;
    try {
      // Persist intent before execution. Audit availability is part of the write boundary.
      await prisma.mcpAuditEvent.create({
        data: {
          id: receiptId,
          subjectUserId: principal.subjectUserId,
          clientId: principal.clientId,
          grantId: principal.grantId,
          businessId: principal.businessId,
          tool: tool.name,
          outcome: 'STARTED',
        },
      });
      recorded = true;
      const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as JsonObject) : {};
      const data = await run(principal, tool, input);
      outcome = 'SUCCEEDED';
      return { ok: true, receiptId, result: JSON.parse(JSON.stringify({ ...data, receipt_id: receiptId })) };
    } catch (error) {
      const safe = publicError(error);
      if (safe.code === 'TEMPORARILY_UNAVAILABLE')
        console.error('[mcp] tool failed', { tool: name, receiptId, error });
      errorCode = safe.code;
      return { ok: false, receiptId, error: safe };
    } finally {
      if (recorded) {
        try {
          await prisma.mcpAuditEvent.update({
            where: { id: receiptId },
            data: { outcome, errorCode, durationMs: Math.min(Date.now() - started, 2147483647) },
          });
        } catch {
          // A failed completion update must not turn a committed operation into an apparent failure.
          console.warn('[mcp] audit completion unavailable', { receiptId });
        }
      }
    }
  }

  return { registry, operations, listTools, callTool };
}

export type McpExecutor = ReturnType<typeof createMcpExecutor>;
