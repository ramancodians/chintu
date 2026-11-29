import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { createAuditLog, type AuditEventInput } from '../audit';
import { McpDomainError, requireMcpOwner, type JsonObject, type McpPrincipal } from './contracts';
import { McpOperationService } from './operations';
import { guardrail, isSideEffectTool, scanUntrusted, UNTRUSTED_NOTICE, type GuardrailVerdict } from '../guardrail';
import {
  featureRequiredError,
  toolFeatureLocked,
  toolVisibleTo,
  type McpCoreToolContext,
  type McpRegisteredTool,
  type McpRegistry,
} from './registry';

/** A Guardrail Agent block as a stable MCP error: the message is the polite reply to show the user. */
export function guardrailError(verdict: GuardrailVerdict): McpDomainError {
  return new McpDomainError('GUARDRAIL_BLOCKED', verdict.safe_reply ?? 'Blocked by the Guardrail Agent.', {
    categories: verdict.categories,
    reason: verdict.reason,
    ...(verdict.eventId ? { guardrail_event_id: verdict.eventId } : {}),
  });
}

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
      'Chintu could not complete this request. For a write, check get_operation before retrying. Give support the receipt ID.',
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
  const audit = createAuditLog(prisma);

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
    const actor = {
      type: principal.clientId === 'webmcp' ? ('user' as const) : ('mcp_client' as const),
      userId: principal.subjectUserId,
      agentId: principal.clientId,
    };
    const readOnly = tool.annotations?.readOnlyHint ?? !isSideEffectTool(tool.name);
    // Guardrail stage (b): every side-effect tool (prepare_*, run_*) is checked before its handler runs, so an
    // abusive call message is refused before any TTS is synthesised. commit_operation is checked in operations.ts.
    if (!readOnly && tool.name !== 'commit_operation') {
      const verdict = await guardrail.check({
        businessId: principal.businessId,
        actor,
        stage: 'mcp_prepare',
        toolName: tool.name,
        toolArgs: args,
      });
      if (verdict.verdict === 'block') throw guardrailError(verdict);
    }
    const result = await tool.handler(ctx, args);
    // Guardrail stage (c): reads that return customer text / transcripts get a data-only notice when they carry
    // injection-looking text. Content is never dropped.
    // The guardrail's own tools return flagged excerpts and the classifier prompt by design: skip them.
    if (readOnly && !tool.name.includes('guardrail')) {
      const serialized = JSON.stringify(result);
      if (serialized.length < 400_000 && scanUntrusted(serialized).flagged) {
        void guardrail.check({
          businessId: principal.businessId,
          actor,
          stage: 'tool_output',
          toolName: tool.name,
          content: serialized.slice(0, 4_000),
          untrusted: true,
        });
        return { guardrail_notice: UNTRUSTED_NOTICE, ...result };
      }
    }
    return result;
  }

  async function callTool(principal: McpPrincipal, name: string, args: unknown): Promise<McpCallOutcome> {
    const receiptId = randomUUID();
    const started = Date.now();
    const tool = registry.getTool(name);
    let recorded = false;
    let outcome: AuditEventInput['outcome'] = 'failure';
    let errorCode: string | null = null;
    try {
      // A tool the connection could use but whose paid feature is off: say how to enable it.
      const locked = tool ? toolFeatureLocked(tool, principal) : null;
      if (tool && locked && toolVisibleTo(tool, { ...principal, features: undefined }, registry)) {
        throw featureRequiredError(locked);
      }
      if (!tool || !toolVisibleTo(tool, principal, registry)) {
        throw new McpDomainError('TOOL_NOT_FOUND', `Tool ${name} is not available to this connection.`);
      }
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
      const result = JSON.parse(JSON.stringify({ ...data, receipt_id: receiptId }));
      outcome = 'success';
      return { ok: true, receiptId, result };
    } catch (error) {
      const safe = publicError(error);
      if (safe.code === 'TEMPORARILY_UNAVAILABLE')
        console.error('[mcp] tool failed', { tool: tool?.name, receiptId, code: safe.code });
      errorCode = safe.code;
      if (
        safe.code === 'FORBIDDEN' ||
        safe.code === 'FEATURE_REQUIRED' ||
        safe.code === 'TOOL_NOT_FOUND' ||
        safe.code === 'GUARDRAIL_BLOCKED'
      )
        outcome = 'denied';
      return { ok: false, receiptId, error: safe };
    } finally {
      const durationMs = Math.min(Date.now() - started, 2147483647);
      audit.enqueue({
        source: 'mcp',
        action: tool?.name ?? 'unknown_tool',
        outcome,
        actorUserId: principal.subjectUserId,
        businessId: principal.businessId,
        targetType: 'tool',
        requestId: receiptId,
        durationMs,
        errorCode,
      });
      if (recorded) {
        try {
          await prisma.mcpAuditEvent.update({
            where: { id: receiptId },
            data: { outcome: outcome === 'success' ? 'SUCCEEDED' : 'ERROR', errorCode, durationMs },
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
