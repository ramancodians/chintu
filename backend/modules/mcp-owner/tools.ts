import { z } from 'zod';
import {
  McpDomainError,
  type JsonObject,
  type McpOperationHandler,
  type McpScope,
  type McpToolContext,
  type McpToolDefinition,
} from '../mcp/contracts';
import { BusinessError } from '../business/errors';
import { daysBetween, isLocalDate, startOfLocalDay } from '../business/time';

export const id = z.string().trim().min(1).max(128);
export const revision = z.iso.datetime();
export const instant = z.iso.datetime({ offset: true });
export const localDate = z.iso.date().refine(isLocalDate, 'Use a valid local calendar date.');
export const limit = z.number().int().min(1).max(100).optional();
export const idempotencyKey = z.string().trim().min(8).max(200).optional();

export function tool<T extends z.ZodType>(
  definition: Pick<McpToolDefinition, 'name' | 'description' | 'scope' | 'requiredScopes' | 'ownerOnly'>,
  schema: T,
  handle: (context: McpToolContext, input: z.output<T>) => Promise<JsonObject>,
  options: { write?: boolean; openWorld?: boolean } = {},
): McpToolDefinition {
  return {
    ...definition,
    inputSchema: z.toJSONSchema(schema, { target: 'draft-07' }) as McpToolDefinition['inputSchema'],
    annotations: {
      readOnlyHint: !options.write,
      destructiveHint: false,
      openWorldHint: options.openWorld ?? false,
    },
    handler: async (context, input) => withBusinessErrors(() => handle(context, schema.parse(input))),
  };
}

export function operation<T extends z.ZodType>(
  action: string,
  scopes: readonly McpScope[],
  schema: T,
  execute: (
    tx: Parameters<McpOperationHandler['execute']>[0],
    principal: Parameters<McpOperationHandler['execute']>[1],
    input: z.output<T>,
    operationId: string,
  ) => Promise<JsonObject>,
  ownerOnly = false,
): McpOperationHandler {
  return {
    action,
    scopes: [...scopes],
    ...(ownerOnly ? { ownerOnly } : {}),
    execute: (tx, principal, command, operationId) =>
      withBusinessErrors(() => execute(tx, principal, schema.parse(command), operationId)),
  };
}

async function withBusinessErrors<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof BusinessError) throw new McpDomainError(error.code, error.message, error.details);
    throw error;
  }
}

export function checkRevision(actual: Date | undefined, expected: string | null) {
  if ((actual?.toISOString() ?? null) !== expected)
    throw new McpDomainError('STALE_PREVIEW', 'The record changed. Review a new preview before committing.');
}

export function dateRange(from: string, to: string, timezone: string, maxDays: number) {
  const days = daysBetween(from, to);
  if (days < 1 || days > maxDays)
    throw new McpDomainError('INVALID_ARGUMENT', `Use a positive local date range of up to ${maxDays} days.`);
  return { from: startOfLocalDay(from, timezone), to: startOfLocalDay(to, timezone), days };
}
