import { z } from 'zod';
import {
  McpDomainError,
  requireMcpScope,
  stableJson,
  type McpDb,
  type McpModuleContribution,
  type McpOperationHandler,
  type McpPrincipal,
} from '../mcp/contracts';
import { paymentEvidence, paymentPayerMatches } from './billing-calculations';
import {
  found,
  id,
  idempotencyKey,
  iso,
  resolveCustomerLinks,
  salesTool,
  stale,
  timestamp,
  version,
} from './shared';

const action = 'SALES_PAYMENT_CONTEXT_SAVE';
const scopes = ['biz:billing:read', 'biz:billing:write'] satisfies McpOperationHandler['scopes'];
const references = { booking_id: id.nullable(), lead_id: id.nullable() };
const contextInput = z
  .object({
    payment_id: id,
    booking_id: references.booking_id.optional(),
    lead_id: references.lead_id.optional(),
    ...idempotencyKey,
  })
  .strict();
const association = z
  .object({
    ...references,
    customer_id: id.nullable(),
    booking_starts_at: timestamp.nullable(),
    lead_title: z.string().nullable(),
    customer_name: z.string().nullable(),
  })
  .strict();
const contextCommand = z
  .object({
    payment_id: id,
    association,
    expected_version: version.nullable(),
    expected_payment_updated_at: timestamp,
  })
  .strict();

type Context = { bookingId: string | null; leadId: string | null; customerId: string | null };

export function paymentContextView(context: Context | null | undefined, principal: McpPrincipal) {
  return {
    booking_id: principal.scopes.includes('biz:bookings:read') ? (context?.bookingId ?? null) : null,
    lead_id: principal.scopes.includes('biz:customers:read') ? (context?.leadId ?? null) : null,
    customer_id: principal.scopes.includes('biz:customers:read') ? (context?.customerId ?? null) : null,
  };
}

async function readPaymentContext(db: McpDb, businessId: string, paymentId: string) {
  const where = { businessId_paymentId: { businessId, paymentId } };
  const [payment, context, invoiceLink] = await Promise.all([
    db.payment.findFirst({ where: { businessId, id: paymentId } }),
    db.salesPaymentContext.findUnique({ where }),
    db.salesInvoicePayment.findUnique({
      where,
      select: { invoice: { select: { customerId: true, bookingId: true, leadId: true } } },
    }),
  ]);
  return { where, payment: found(payment, 'Payment'), context, invoice: invoiceLink?.invoice ?? null };
}

async function validatedReferences(
  db: McpDb,
  principal: McpPrincipal,
  row: Awaited<ReturnType<typeof readPaymentContext>>,
  bookingId: string | null,
  leadId: string | null,
) {
  if (bookingId || row.context?.bookingId) requireMcpScope(principal, 'biz:bookings:read');
  if (leadId || row.context?.leadId) requireMcpScope(principal, 'biz:customers:read');
  if (!bookingId && !leadId)
    return {
      booking_id: null,
      lead_id: null,
      customer_id: null,
      booking_starts_at: null,
      lead_title: null,
      customer_name: null,
    };
  const linked = await resolveCustomerLinks(db, principal, {
    customer_id: null,
    booking_id: bookingId,
    lead_id: leadId,
  });
  const { booking, lead, customer } = linked;
  if (booking && lead?.bookingId && booking.id !== lead.bookingId) {
    throw new McpDomainError('INVALID_ARGUMENT', 'The lead is already linked to a different booking.');
  }
  const contact = customer ?? (lead?.contactName ? { name: lead.contactName } : null);
  if (!contact || !paymentPayerMatches(row.payment, contact)) {
    throw new McpDomainError('INVALID_ARGUMENT', 'The payment payer must match the booking or lead contact.');
  }
  if (
    booking &&
    lead &&
    !lead.customerId &&
    (!lead.contactName || !paymentPayerMatches(row.payment, { name: lead.contactName }))
  ) {
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'The selected lead contact must also match the payment payer.',
    );
  }
  const invoice = row.invoice;
  if (
    invoice &&
    ((customer && invoice.customerId !== customer.id) ||
      (bookingId && invoice.bookingId && invoice.bookingId !== bookingId) ||
      (leadId && invoice.leadId && invoice.leadId !== leadId))
  ) {
    throw new McpDomainError(
      'CONFLICT',
      'This payment is linked to an invoice with a different customer, booking or lead.',
    );
  }
  return {
    booking_id: bookingId,
    lead_id: leadId,
    customer_id: customer?.id ?? null,
    booking_starts_at: iso(booking?.startsAt),
    lead_title: lead?.title ?? null,
    customer_name: contact.name,
  };
}

export async function customerPaymentActivity(
  db: McpDb,
  businessId: string,
  customerId: string,
  limit: number,
) {
  const take = Math.min(100, Math.max(1, limit)) + 1;
  const [contextLinks, invoiceLinks] = await Promise.all([
    db.salesPaymentContext.findMany({
      where: { businessId, customerId },
      orderBy: [{ updatedAt: 'desc' }, { paymentId: 'desc' }],
      take,
      select: { paymentId: true, updatedAt: true },
    }),
    db.salesInvoicePayment.findMany({
      where: { businessId, invoice: { businessId, customerId } },
      orderBy: [{ createdAt: 'desc' }, { paymentId: 'desc' }],
      take,
      select: { paymentId: true, invoiceId: true, createdAt: true },
    }),
  ]);
  const newest = new Map<string, Date>();
  const invoiceByPayment = new Map(invoiceLinks.map((link) => [link.paymentId, link.invoiceId]));
  const directPaymentIds = new Set(contextLinks.map((link) => link.paymentId));
  for (const link of [
    ...contextLinks.map((row) => ({ paymentId: row.paymentId, at: row.updatedAt })),
    ...invoiceLinks.map((row) => ({ paymentId: row.paymentId, at: row.createdAt })),
  ]) {
    if (link.at > (newest.get(link.paymentId) ?? new Date(0))) newest.set(link.paymentId, link.at);
  }
  const ids = [...newest].sort((a, b) => b[1].valueOf() - a[1].valueOf() || b[0].localeCompare(a[0]));
  const paymentRows = await db.payment.findMany({
    where: { businessId, id: { in: ids.map(([paymentId]) => paymentId) } },
  });
  const byId = new Map(paymentRows.map((payment) => [payment.id, payment]));
  return {
    payments: ids.slice(0, take - 1).flatMap(([paymentId, linkedAt]) => {
      const payment = byId.get(paymentId);
      return payment
        ? [
            {
              id: payment.id,
              receipt_number: payment.receiptNumber,
              status: payment.status,
              currency: payment.currency,
              amount_minor: payment.amount,
              payment_evidence: paymentEvidence(payment),
              invoice_id: invoiceByPayment.get(payment.id) ?? null,
              has_direct_context: directPaymentIds.has(payment.id),
              paid_at: iso(payment.paidAt),
              linked_at: iso(linkedAt),
            },
          ]
        : [];
    }),
    missing_payment_count: ids.slice(0, take - 1).filter(([paymentId]) => !byId.has(paymentId)).length,
    truncated: ids.length >= take || contextLinks.length === take || invoiceLinks.length === take,
  };
}

export const paymentContextMcp: McpModuleContribution = {
  mcpTools: [
    salesTool(contextInput, {
      name: 'prepare_payment_linkage',
      description:
        'Preview attaching an existing payment ID to a booking, lead or both. Create a payment request or find a recorded payment first. Null clears that link. Confirming changes only the association and takes no payment.',
      scope: 'biz:billing:write',
      requiredScopes: ['biz:billing:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = contextInput.parse(args);
        if (input.booking_id === undefined && input.lead_id === undefined) {
          throw new McpDomainError('INVALID_ARGUMENT', 'Provide a booking or lead change.');
        }
        const row = await readPaymentContext(prisma, principal.businessId, input.payment_id);
        const bookingId =
          input.booking_id === undefined ? (row.context?.bookingId ?? null) : input.booking_id;
        const leadId = input.lead_id === undefined ? (row.context?.leadId ?? null) : input.lead_id;
        const checked = await validatedReferences(prisma, principal, row, bookingId, leadId);
        const command = {
          payment_id: row.payment.id,
          association: checked,
          expected_version: row.context?.version ?? null,
          expected_payment_updated_at: row.payment.updatedAt.toISOString(),
        };
        return prepareOperation({
          action,
          command,
          idempotencyKey: input.idempotency_key,
          preview: {
            payment: {
              id: row.payment.id,
              receipt_number: row.payment.receiptNumber,
              amount_minor: row.payment.amount,
              currency: row.payment.currency,
              status: row.payment.status,
              payer_name: row.payment.payerName,
            },
            before: paymentContextView(row.context, principal),
            after: checked,
          },
        });
      },
    }),
  ],
  mcpOperations: [
    {
      action,
      scopes,
      execute: async (tx, principal, raw) => {
        const input = contextCommand.parse(raw);
        const row = await readPaymentContext(tx, principal.businessId, input.payment_id);
        if (
          (row.context?.version ?? null) !== input.expected_version ||
          row.payment.updatedAt.toISOString() !== input.expected_payment_updated_at
        )
          stale();
        const checked = await validatedReferences(
          tx,
          principal,
          row,
          input.association.booking_id,
          input.association.lead_id,
        );
        if (stableJson(checked) !== stableJson(input.association)) stale();
        const data = {
          bookingId: checked.booking_id,
          leadId: checked.lead_id,
          customerId: checked.customer_id,
          updatedBy: principal.subjectUserId,
        };
        if (!checked.booking_id && !checked.lead_id) {
          if (row.context)
            await tx.salesPaymentContext.update({
              where: row.where,
              data: { ...data, version: { increment: 1 } },
            });
          return { payment_id: row.payment.id, context: null };
        }
        const saved = await tx.salesPaymentContext.upsert({
          where: row.where,
          create: { ...data, businessId: principal.businessId, paymentId: row.payment.id },
          update: { ...data, version: { increment: 1 } },
        });
        return { payment_id: row.payment.id, context: paymentContextView(saved, principal) };
      },
    },
  ],
};
