import { z } from 'zod';
import type { McpDb, McpModuleContribution } from '../mcp/contracts';
import { McpDomainError } from '../mcp/contracts';
import { getCustomer, lockBusiness } from '../business';
import { checkRevision, id, idempotencyKey, limit, operation, revision, tool } from './tools';

const label = z.string().trim().min(1).max(160);
const sku = z.string().trim().min(1).max(80);
const quantity = z.number().int().min(1).max(100_000);
const line = z.strictObject({ sku, name: label, quantity });
const orderStates = z.enum(['NEW', 'IN_PROGRESS', 'READY', 'COMPLETED', 'CANCELLED']);
const orderChange = z.strictObject({
  order_number: id,
  source: label,
  status: orderStates,
  items: z.array(line).min(1).max(50).optional(),
  customer_id: id.optional(),
});
const stockChange = z.strictObject({
  sku,
  name: label,
  quantity: z.number().int().min(0).max(100_000_000),
  reorder_level: z.number().int().min(0).max(100_000_000),
});
const purchaseChange = z.strictObject({
  supplier: label,
  items: z.array(z.strictObject({ sku, quantity })).min(1).max(50),
  note: z.string().trim().min(1).max(400).optional(),
});
const commerceScopes = ['biz:billing:write', 'biz:billing:read'] as const;

async function getOrder(db: McpDb, businessId: string, input: z.output<typeof orderChange>) {
  return db.ownerOrder.findUnique({
    where: {
      businessId_source_orderNumber: { businessId, source: input.source, orderNumber: input.order_number },
    },
  });
}
function checkOrderTransition(current: string | undefined, input: z.output<typeof orderChange>) {
  if (!current) {
    if (!input.items?.length)
      throw new McpDomainError(
        'NOT_FOUND',
        'Order not found. To log an external order, include its line items.',
      );
    return;
  }
  if (input.items || input.customer_id)
    throw new McpDomainError('INVALID_ARGUMENT', 'For existing orders, provide the new status only.');
  if (current === input.status) return;
  if (
    current === 'COMPLETED' ||
    current === 'CANCELLED' ||
    orderStates.options.indexOf(input.status) <
      orderStates.options.indexOf(current as z.output<typeof orderStates>)
  )
    throw new McpDomainError(
      'INVALID_STATE',
      'An order can progress toward completion or be cancelled while open.',
    );
}

async function purchaseLines(db: McpDb, businessId: string, input: z.output<typeof purchaseChange>) {
  const requested = input.items.map((item) => item.sku);
  if (new Set(requested).size !== requested.length)
    throw new McpDomainError('INVALID_ARGUMENT', 'List each SKU only once.');
  const stocked = await db.ownerStockItem.findMany({
    where: { businessId, sku: { in: requested } },
    select: { sku: true, name: true },
  });
  const bySku = new Map(stocked.map((item) => [item.sku, item.name]));
  return input.items.map((item) => {
    const name = bySku.get(item.sku);
    if (!name) throw new McpDomainError('NOT_FOUND', 'A requested SKU is missing from your stock register.');
    return { ...item, name };
  });
}

export const commerceMcp: McpModuleContribution = {
  mcpTools: [
    tool(
      {
        name: 'list_orders',
        scope: 'biz:billing:read',
        description: 'List recorded orders by fulfillment status and point-of-sale source.',
      },
      z.strictObject({
        status: orderStates.optional(),
        source: label.optional(),
        after_id: id.optional(),
        limit,
      }),
      async ({ prisma, principal }, input) => {
        const take = input.limit ?? 25;
        const rows = await prisma.ownerOrder.findMany({
          where: {
            businessId: principal.businessId,
            source: input.source,
            status: input.status,
            ...(input.after_id ? { id: { gt: input.after_id } } : {}),
          },
          orderBy: { id: 'asc' },
          take: take + 1,
        });
        return {
          orders: rows.slice(0, take),
          next_after_id: rows.length > take ? rows[take - 1]?.id : null,
          source: 'D10 Lite order register',
        };
      },
    ),
    tool(
      {
        name: 'prepare_order_status',
        scope: commerceScopes[0],
        requiredScopes: [commerceScopes[1]],
        description: 'Preview a recorded order status change, or log an external order with its line items.',
      },
      orderChange.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...change } = input;
        const current = await getOrder(context.prisma, context.principal.businessId, change);
        checkOrderTransition(current?.status, change);
        if (input.customer_id) {
          if (!context.principal.scopes.includes('biz:customers:read'))
            throw new McpDomainError('FORBIDDEN', 'Customer access is required to link an order.');
          await getCustomer(context.prisma, context.principal.businessId, input.customer_id);
        }
        return context.prepareOperation({
          action: 'OWNER_ORDER_STATUS',
          command: { ...change, expected: current?.updatedAt.toISOString() ?? null },
          preview: {
            order: change.order_number,
            source: change.source,
            existing_status: current?.status ?? null,
            proposed_status: change.status,
            items: current?.items ?? change.items,
            destination: 'D10 Lite order register',
          },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
    tool(
      {
        name: 'get_stock_alerts',
        scope: 'biz:billing:read',
        description: 'Find stock register items at or below their recorded reorder level.',
      },
      z.strictObject({ limit }),
      async ({ prisma, principal }, input) => {
        const take = input.limit ?? 30;
        const rows = await prisma.ownerStockItem.findMany({
          where: {
            businessId: principal.businessId,
            quantity: { lte: prisma.ownerStockItem.fields.reorderLevel },
          },
          orderBy: [{ quantity: 'asc' }, { sku: 'asc' }],
          take: take + 1,
        });
        return {
          low_stock: rows.slice(0, take),
          truncated: rows.length > take,
          source: 'D10 Lite stock register',
        };
      },
    ),
    tool(
      {
        name: 'prepare_stock_update',
        scope: commerceScopes[0],
        requiredScopes: [commerceScopes[1]],
        description: 'Preview recording a counted stock quantity and reorder level for a SKU.',
      },
      stockChange.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...change } = input;
        const current = await context.prisma.ownerStockItem.findUnique({
          where: { businessId_sku: { businessId: context.principal.businessId, sku: change.sku } },
        });
        return context.prepareOperation({
          action: 'OWNER_STOCK_UPDATE',
          command: { ...change, expected: current?.updatedAt.toISOString() ?? null },
          preview: { current, proposed: change },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
    tool(
      {
        name: 'prepare_purchase_order',
        scope: commerceScopes[0],
        requiredScopes: [commerceScopes[1]],
        description: 'Preview a purchase order for recorded stock items and save it in D10 Lite.',
      },
      purchaseChange.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...change } = input;
        const items = await purchaseLines(context.prisma, context.principal.businessId, change);
        return context.prepareOperation({
          action: 'OWNER_PURCHASE_ORDER',
          command: { ...change, item_names: items.map((item) => item.name) },
          preview: {
            supplier: input.supplier,
            items,
            note: input.note ?? null,
            destination: 'D10 Lite purchase order record',
          },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
  ],
  mcpOperations: [
    operation(
      'OWNER_ORDER_STATUS',
      commerceScopes,
      orderChange.extend({ expected: revision.nullable() }),
      async (tx, principal, input) => {
        await lockBusiness(tx, principal.businessId);
        const current = await getOrder(tx, principal.businessId, input);
        checkRevision(current?.updatedAt, input.expected);
        checkOrderTransition(current?.status, input);
        if (input.customer_id) {
          if (!principal.scopes.includes('biz:customers:read'))
            throw new McpDomainError('FORBIDDEN', 'Customer access is required to link an order.');
          await getCustomer(tx, principal.businessId, input.customer_id);
        }
        const row = current
          ? await tx.ownerOrder.update({ where: { id: current.id }, data: { status: input.status } })
          : await tx.ownerOrder.create({
              data: {
                businessId: principal.businessId,
                source: input.source,
                orderNumber: input.order_number,
                status: input.status,
                customerId: input.customer_id,
                items: input.items ?? [],
              },
            });
        return { order: row };
      },
    ),
    operation(
      'OWNER_STOCK_UPDATE',
      commerceScopes,
      stockChange.extend({ expected: revision.nullable() }),
      async (tx, principal, input) => {
        const where = { businessId_sku: { businessId: principal.businessId, sku: input.sku } };
        const current = await tx.ownerStockItem.findUnique({ where });
        checkRevision(current?.updatedAt, input.expected);
        const data = { name: input.name, quantity: input.quantity, reorderLevel: input.reorder_level };
        const row = await tx.ownerStockItem.upsert({
          where,
          create: { ...data, sku: input.sku, businessId: principal.businessId },
          update: data,
        });
        return { stock_item: row };
      },
    ),
    operation(
      'OWNER_PURCHASE_ORDER',
      commerceScopes,
      purchaseChange.extend({ item_names: z.array(label) }),
      async (tx, principal, input) => {
        const items = await purchaseLines(tx, principal.businessId, input);
        if (JSON.stringify(items.map((item) => item.name)) !== JSON.stringify(input.item_names))
          throw new McpDomainError(
            'STALE_PREVIEW',
            'A stock item changed. Prepare the purchase order again.',
          );
        const row = await tx.ownerPurchaseOrder.create({
          data: {
            businessId: principal.businessId,
            supplier: input.supplier,
            items,
            note: input.note,
            createdBy: principal.subjectUserId,
          },
        });
        return { purchase_order: row, external_delivery: 'not_sent' };
      },
    ),
  ],
};
