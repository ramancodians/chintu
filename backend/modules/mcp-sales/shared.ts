import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  type McpDb,
  type McpInputSchema,
  type McpPrincipal,
  type McpScope,
  type McpToolDefinition,
} from '../mcp/contracts';

export const id = z.string().trim().min(1).max(200);
export const timestamp = z.iso.datetime({ offset: true });
export const page = {
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(600).optional(),
};
export const idempotencyKey = { idempotency_key: id.optional() };
export const version = z.number().int().positive();
export const shortText = z.string().trim().min(1).max(180);
export const noteText = z.string().trim().min(1).max(1500);

export function salesTool(
  schema: z.ZodType,
  definition: Omit<McpToolDefinition, 'inputSchema' | 'annotations'> & { change?: boolean },
): McpToolDefinition {
  const json = z.toJSONSchema(schema, { io: 'input' });
  delete json.$schema;
  const { change, ...tool } = definition;
  return {
    ...tool,
    inputSchema: json as unknown as McpInputSchema,
    annotations: { readOnlyHint: !change, destructiveHint: false, openWorldHint: false },
  };
}

export function pageCursor(raw: string | undefined) {
  if (!raw) return null;
  try {
    const cursor = z
      .object({ id, updated_at: timestamp })
      .strict()
      .parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    return { id: cursor.id, updatedAt: new Date(cursor.updated_at) };
  } catch {
    throw new McpDomainError('INVALID_ARGUMENT', 'Invalid cursor. Start again without a cursor.');
  }
}

export function afterCursor(raw: string | undefined) {
  const cursor = pageCursor(raw);
  return cursor
    ? {
        OR: [{ updatedAt: { lt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { lt: cursor.id } }],
      }
    : {};
}

export const newestFirst = [{ updatedAt: 'desc' as const }, { id: 'desc' as const }];

export function pageRows<T extends { id: string; updatedAt: Date }>(rows: T[], limit: number) {
  const visible = rows.slice(0, limit);
  const last = visible.at(-1);
  return {
    rows: visible,
    next_cursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify({ id: last.id, updated_at: last.updatedAt.toISOString() })).toString(
            'base64url',
          )
        : null,
  };
}

export function iso(date?: Date | null) {
  return date?.toISOString() ?? null;
}

export function dateField(value?: string | null) {
  return value == null ? null : new Date(value);
}

export function dateRange(from: string, to: string) {
  const gte = new Date(from);
  const lt = new Date(to);
  if (lt <= gte || lt.valueOf() - gte.valueOf() > 366 * 86_400_000) {
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose a positive date range of at most 366 days.');
  }
  return { gte, lt };
}

export function found<T>(row: T | null, label: string): T {
  if (!row) throw new McpDomainError('NOT_FOUND', `${label} not found in this business.`);
  return row;
}

export function stale() {
  throw new McpDomainError(
    'STALE_PREVIEW',
    'This record changed after the preview. Read it and prepare again.',
  );
}

export async function requireAssignee(db: McpDb, principal: McpPrincipal, assignee: string | null) {
  if (!assignee) return null;
  const { businessId, businessOwnerUserId, subjectUserId } = principal;
  if (assignee !== subjectUserId && subjectUserId !== businessOwnerUserId) {
    const manager = await db.businessMembership.findFirst({
      where: { businessId, userId: subjectUserId, status: 'ACTIVE', role: 'MANAGER' },
      select: { id: true },
    });
    if (!manager)
      throw new McpDomainError('FORBIDDEN', 'Only the owner or a manager can assign someone else.');
  }
  if (assignee === businessOwnerUserId) {
    return found(
      await db.business.findFirst({ where: { id: businessId, userId: assignee }, select: { userId: true } }),
      'Assignee',
    ).userId;
  }
  return found(
    await db.businessMembership.findFirst({
      where: { businessId, userId: assignee, status: 'ACTIVE' },
      select: { userId: true },
    }),
    'Assignee',
  ).userId;
}

export async function resolveCustomerLinks(
  db: McpDb,
  principal: McpPrincipal,
  links: {
    customer_id: string | null;
    conversation_id?: string | null;
    booking_id?: string | null;
    lead_id?: string | null;
  },
) {
  const { businessId } = principal;
  const conditionalScope = (value: string | null | undefined, scope: McpScope) => {
    if (value) requireMcpScope(principal, scope);
  };
  conditionalScope(links.conversation_id, 'biz:communications:read');
  conditionalScope(links.booking_id, 'biz:bookings:read');
  conditionalScope(links.lead_id, 'biz:customers:read');
  const [conversation, booking, lead] = await Promise.all([
    links.conversation_id
      ? db.conversation
          .findFirst({
            where: { businessId, id: links.conversation_id },
            select: { id: true, customerId: true, contactName: true, channel: true },
          })
          .then((row) => found(row, 'Conversation'))
      : null,
    links.booking_id
      ? db.booking
          .findFirst({
            where: { businessId, id: links.booking_id },
            select: { id: true, customerId: true, serviceId: true, startsAt: true },
          })
          .then((row) => found(row, 'Booking'))
      : null,
    links.lead_id
      ? db.salesLead
          .findFirst({
            where: { businessId, id: links.lead_id },
            select: {
              id: true,
              customerId: true,
              serviceId: true,
              contactName: true,
              bookingId: true,
              title: true,
            },
          })
          .then((row) => found(row, 'Lead'))
      : null,
  ]);
  const candidates = new Set(
    [links.customer_id, conversation?.customerId, booking?.customerId, lead?.customerId].filter(
      (value): value is string => Boolean(value),
    ),
  );
  if (candidates.size > 1)
    throw new McpDomainError('INVALID_ARGUMENT', 'These records belong to different customers.');
  const [customerId] = candidates;
  conditionalScope(customerId, 'biz:customers:read');
  const customer = customerId
    ? found(
        await db.customer.findFirst({
          where: { businessId, id: customerId },
          select: { id: true, name: true, phone: true },
        }),
        'Customer',
      )
    : null;
  return { conversation, booking, lead, customer };
}
