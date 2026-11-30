import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { WEBMCP_GRANT_ID, assertMcpPrincipal, isBusinessAgentMcpPrincipal, scopeList } from './auth';
import { guardrail, OUTBOUND_ACTIONS } from '../guardrail';
import {
  McpDomainError,
  requireMcpOwner,
  requireMcpScope,
  stableJson,
  type JsonObject,
  type McpDb,
  type McpOperationHandler,
  type McpPrincipal,
} from './contracts';

export const MCP_OPERATION_TTL_MS = 10 * 60_000;
const json = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;

interface StoredOperation {
  id: string;
  action: string;
  subjectUserId: string;
  clientId: string;
  grantId: string;
  businessId: string;
  payloadHash: string;
  status: string;
  expiresAt: Date;
  preview: unknown;
  result: unknown;
}

/**
 * Durable prepare/commit for every MCP write (ported from D10's McpOperationService, made generic):
 * prepare stores the exact command + preview under an idempotency key and returns an HMAC token bound to
 * the principal; commit re-checks the grant, scopes and ownership, then runs the registered handler once
 * in a transaction. Committing an executed operation replays its stored result.
 */
export class McpOperationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secret: string,
    private readonly handlers: Map<string, McpOperationHandler>,
  ) {
    if (!secret) throw new Error('MCP operation signing requires the application signing secret.');
  }

  private handler(action: string): McpOperationHandler {
    const handler = this.handlers.get(action);
    if (!handler)
      throw new McpDomainError('UNKNOWN_OPERATION', `No operation handler is registered for ${action}.`);
    return handler;
  }

  private async authorize(db: McpDb, principal: McpPrincipal, handler: McpOperationHandler) {
    for (const scope of handler.scopes) requireMcpScope(principal, scope);
    if (handler.ownerOnly) await requireMcpOwner(db, principal);
  }

  private token(id: string, principal: McpPrincipal) {
    return createHmac('sha256', this.secret)
      .update(
        stableJson([
          'd10:mcp:operation:v1',
          id,
          principal.subjectUserId,
          principal.clientId,
          principal.grantId,
          principal.businessId,
        ]),
      )
      .digest('base64url');
  }

  async prepare(
    principal: McpPrincipal,
    input: { action: string; command: JsonObject; preview: JsonObject; idempotencyKey?: string },
  ): Promise<JsonObject> {
    const handler = this.handler(input.action);
    await this.authorize(this.prisma, principal, handler);
    const idempotencyKey = input.idempotencyKey?.slice(0, 200) || randomUUID();
    const payloadHash = createHash('sha256')
      .update(stableJson({ action: input.action, command: input.command }))
      .digest('hex');
    const where = {
      grantId_subjectUserId_idempotencyKey: {
        grantId: principal.grantId,
        subjectUserId: principal.subjectUserId,
        idempotencyKey,
      },
    };
    const existing = await this.prisma.mcpOperation.findUnique({ where });
    if (existing) return this.prepared(existing, principal, payloadHash);
    try {
      const operation = await this.prisma.mcpOperation.create({
        data: {
          id: randomUUID(),
          subjectUserId: principal.subjectUserId,
          clientId: principal.clientId,
          grantId: principal.grantId,
          businessId: principal.businessId,
          action: input.action,
          idempotencyKey,
          payloadHash,
          command: json(input.command),
          preview: json(input.preview),
          expiresAt: new Date(Date.now() + MCP_OPERATION_TTL_MS),
        },
      });
      return this.prepared(operation, principal, payloadHash);
    } catch (error) {
      const raced = await this.prisma.mcpOperation.findUnique({ where });
      if (raced) return this.prepared(raced, principal, payloadHash);
      throw error;
    }
  }

  private prepared(operation: StoredOperation, principal: McpPrincipal, hash: string): JsonObject {
    this.requireBinding(operation, principal);
    if (operation.payloadHash !== hash)
      throw new McpDomainError('IDEMPOTENCY_CONFLICT', 'Use a new idempotency key for different parameters.');
    if (operation.status === 'PENDING' && operation.expiresAt <= new Date())
      throw new McpDomainError('OPERATION_EXPIRED', 'Prepare a new operation with a new idempotency key.');
    return {
      operation_id: operation.id,
      action: operation.action,
      status: operation.status.toLowerCase(),
      preview: operation.preview,
      expires_at: operation.expiresAt.toISOString(),
      ...(operation.status === 'PENDING'
        ? {
            operation_token: this.token(operation.id, principal),
            requires_confirmation: true,
            approval_notice:
              'Show this exact preview to the user and get their approval, then call commit_operation with operation_id and operation_token.',
          }
        : { result: operation.result }),
    };
  }

  private requireBinding(
    operation: { subjectUserId: string; clientId: string; grantId: string; businessId: string },
    principal: McpPrincipal,
  ) {
    if (
      operation.subjectUserId !== principal.subjectUserId ||
      operation.clientId !== principal.clientId ||
      operation.grantId !== principal.grantId ||
      operation.businessId !== principal.businessId
    )
      throw new McpDomainError('NOT_FOUND', 'Operation not found.');
  }

  async get(principal: McpPrincipal, operationId: string): Promise<JsonObject> {
    const operation = await this.prisma.mcpOperation.findFirst({
      where: { id: operationId, grantId: principal.grantId, subjectUserId: principal.subjectUserId },
    });
    if (!operation) throw new McpDomainError('NOT_FOUND', 'Operation not found.');
    this.requireBinding(operation, principal);
    await this.authorize(this.prisma, principal, this.handler(operation.action));
    return {
      operation_id: operation.id,
      action: operation.action,
      status:
        operation.status === 'PENDING' && operation.expiresAt <= new Date()
          ? 'expired'
          : operation.status.toLowerCase(),
      preview: operation.preview,
      result: operation.result,
      expires_at: operation.expiresAt.toISOString(),
      executed_at: operation.executedAt?.toISOString() ?? null,
    };
  }

  async commit(principal: McpPrincipal, operationId: string, token: string): Promise<JsonObject> {
    const expected = Buffer.from(this.token(operationId, principal));
    const supplied = Buffer.from(token);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      throw new McpDomainError('INVALID_CONFIRMATION', 'Invalid operation token.');
    }
    // Guardrail stage (b) at commit: outbound actions re-run the rules (recipient, rate limits, quiet hours, content)
    // right before they execute. The LLM already saw this payload-hash-bound command at prepare time.
    const pending = await this.prisma.mcpOperation.findFirst({
      where: { id: operationId, grantId: principal.grantId, subjectUserId: principal.subjectUserId, status: 'PENDING' },
      select: { action: true, command: true },
    });
    if (pending && OUTBOUND_ACTIONS.has(pending.action)) {
      const verdict = await guardrail.check({
        businessId: principal.businessId,
        actor: {
          type: principal.clientId === 'webmcp' ? 'user' : 'mcp_client',
          userId: principal.subjectUserId,
          agentId: principal.clientId,
        },
        stage: 'mcp_commit',
        action: pending.action,
        toolArgs: (pending.command ?? {}) as Record<string, unknown>,
        mode: 'rules',
      });
      if (verdict.verdict === 'block')
        throw new McpDomainError('GUARDRAIL_BLOCKED', verdict.safe_reply ?? 'Blocked by the Guardrail Agent.', {
          categories: verdict.categories,
          reason: verdict.reason,
          ...(verdict.eventId ? { guardrail_event_id: verdict.eventId } : {}),
        });
    }
    return this.prisma.$transaction(
      async (tx) => {
        // Recheck the live grant (OAuth) inside the write transaction; revocation wins over in-flight commits.
        let grantScopes: string[] | null = null;
        if (principal.grantId !== WEBMCP_GRANT_ID && !isBusinessAgentMcpPrincipal(principal)) {
          const grant = await tx.mcpGrant.findFirst({
            where: {
              id: principal.grantId,
              subjectUserId: principal.subjectUserId,
              clientId: principal.clientId,
              businessId: principal.businessId,
              revokedAt: null,
              expiresAt: { gt: new Date() },
            },
          });
          if (!grant) throw new McpDomainError('FORBIDDEN', 'This connection has expired or was revoked.');
          grantScopes = scopeList(grant.scopes);
        }
        const operation = await tx.mcpOperation.findFirst({
          where: { id: operationId, grantId: principal.grantId, subjectUserId: principal.subjectUserId },
        });
        if (!operation) throw new McpDomainError('NOT_FOUND', 'Operation not found.');
        this.requireBinding(operation, principal);
        const handler = this.handler(operation.action);
        await this.authorize(tx, principal, handler);
        if (grantScopes) await this.authorize(tx, { ...principal, scopes: grantScopes }, handler);
        try {
          await assertMcpPrincipal(tx, principal);
        } catch (error) {
          throw new McpDomainError('FORBIDDEN', error instanceof Error ? error.message : 'Reconnect Chintu.');
        }
        if (operation.status === 'EXECUTED')
          return { operation_id: operation.id, status: 'executed', replayed: true, result: operation.result };
        if (operation.status !== 'PENDING' || operation.expiresAt <= new Date())
          throw new McpDomainError('OPERATION_EXPIRED', 'Prepare a new operation before committing.');
        // Claim the row first so a concurrent commit cannot execute the handler twice.
        const claimed = await tx.mcpOperation.updateMany({
          where: { id: operation.id, status: 'PENDING' },
          data: { status: 'EXECUTING' },
        });
        if (claimed.count !== 1)
          throw new McpDomainError(
            'CONFLICT',
            'This operation is already being committed. Check get_operation.',
          );
        const result = json(
          await handler.execute(tx, principal, operation.command as JsonObject, operation.id),
        );
        await tx.mcpOperation.update({
          where: { id: operation.id },
          data: { status: 'EXECUTED', executedAt: new Date(), result },
        });
        return { operation_id: operation.id, status: 'executed', replayed: false, result };
      },
      { timeout: 15_000 },
    );
  }
}
