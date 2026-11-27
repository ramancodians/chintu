import { z } from 'zod';
import { Prisma, type Payment, type SalesInvoice, type SalesQuote } from '../../generated/prisma/client';
import {
  McpDomainError,
  stableJson,
  type McpDb,
  type McpModuleContribution,
  type McpOperationHandler,
  type McpPrincipal,
} from '../mcp/contracts';
import { invoiceTotals, paymentEvidence, paymentPayerMatches } from './billing-calculations';
import {
  afterCursor,
  dateField,
  found,
  id,
  idempotencyKey,
  iso,
  newestFirst,
  page,
  pageCursor,
  pageRows,
  resolveCustomerLinks,
  salesTool,
  shortText,
  stale,
  timestamp,
  version,
} from './shared';

export const currency = z.string().regex(/^[A-Z]{3}$/);
const MAX_MINOR = 2_147_483_647;
const MAX_LINKS_PER_INVOICE = 100;
const amount = z.number().int().min(0).max(MAX_MINOR);
const line = z
  .object({
    description: shortText,
    quantity: z.number().int().min(1).max(100_000),
    unit_amount_minor: amount,
    tax_amount_minor: amount.default(0),
  })
  .strict();
const lines = z.array(line).min(1).max(30);
const quoteStatus = z.enum(['DRAFT', 'SENT', 'ACCEPTED', 'DECLINED', 'CANCELLED']);
const saleFields = z
  .object({
    customer_id: id,
    lead_id: id.nullable(),
    booking_id: id.nullable(),
    title: shortText,
    items: lines,
    currency,
  })
  .strict();
const quoteFields = saleFields.extend({ valid_until: timestamp.nullable() });
const quoteInput = quoteFields
  .partial()
  .extend({
    quote_id: id.optional(),
    expected_version: version.optional(),
    status: quoteStatus.optional(),
    ...idempotencyKey,
  })
  .strict();
const quoteList = z.object({ status: quoteStatus.optional(), customer_id: id.optional(), ...page }).strict();
const quoteData = quoteFields.extend({
  customer_name: shortText,
  status: quoteStatus,
  amount_minor: amount,
});
const quoteCommand = z
  .object({ existing: z.object({ id, version }).strict().nullable(), quote: quoteData })
  .strict();
const paymentLinkIds = z.array(id).max(20).default([]);
const invoiceInput = saleFields
  .partial()
  .extend({
    quote_id: id.optional(),
    invoice_id: id.optional(),
    expected_version: version.optional(),
    issued_at: timestamp.optional(),
    due_at: timestamp.nullable().optional(),
    payment_ids: paymentLinkIds,
    ...idempotencyKey,
  })
  .strict();
const invoiceList = z.object({ customer_id: id.optional(), currency: currency.optional(), ...page }).strict();
const paymentSnapshot = z.object({ id, updated_at: timestamp }).strict();
const invoiceData = saleFields.extend({
  quote_id: id.nullable(),
  quote_version: version.nullable(),
  customer_name: shortText,
  seller_name: z.string().min(1),
  seller_tax_id: z.string().nullable(),
  amount_minor: amount,
  issued_at: timestamp.nullable(),
  due_at: timestamp.nullable(),
});
const invoiceCommand = z
  .object({
    existing: z.object({ id, version }).strict().nullable(),
    invoice: invoiceData,
    payment_snapshots: z.array(paymentSnapshot).max(20),
  })
  .strict();
const writing = [
  'biz:billing:read',
  'biz:billing:write',
  'biz:customers:read',
] satisfies McpOperationHandler['scopes'];

type Sale = z.infer<typeof saleFields>;
type Line = z.infer<typeof line>;
type QuoteData = z.infer<typeof quoteData>;
type InvoiceData = z.infer<typeof invoiceData>;

function saleTotal(items: Line[]) {
  const result = items.reduce(
    (sum, item) => sum + item.quantity * item.unit_amount_minor + item.tax_amount_minor,
    0,
  );
  if (result <= 0 || result > MAX_MINOR) {
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'The total must be positive and within the supported amount.',
    );
  }
  return result;
}

function quoteFieldsFromRow(row: SalesQuote): QuoteData {
  return {
    customer_id: row.customerId,
    customer_name: row.customerName,
    lead_id: row.leadId,
    booking_id: row.bookingId,
    title: row.title,
    items: lines.parse(row.items),
    amount_minor: row.amountMinor,
    currency: row.currency,
    status: row.status,
    valid_until: iso(row.validUntil),
  };
}

function quoteView(row: SalesQuote, principal: McpPrincipal) {
  const fields = quoteFieldsFromRow(row);
  if (!principal.scopes.includes('biz:customers:read')) fields.lead_id = null;
  if (!principal.scopes.includes('biz:bookings:read')) fields.booking_id = null;
  return {
    id: row.id,
    ...fields,
    accepted_at: iso(row.acceptedAt),
    version: row.version,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

async function resolveSale(db: McpDb, principal: McpPrincipal, sale: Sale) {
  const links = await resolveCustomerLinks(db, principal, sale);
  const customer = found(links.customer, 'Customer');
  return { ...sale, customer_name: customer.name, amount_minor: saleTotal(sale.items) };
}

async function prepareQuoteData(
  db: McpDb,
  principal: McpPrincipal,
  input: z.infer<typeof quoteInput>,
  current: SalesQuote | null,
) {
  const movingTo = input.status ?? current?.status ?? 'DRAFT';
  if (current?.status === 'ACCEPTED' || current?.status === 'DECLINED' || current?.status === 'CANCELLED') {
    throw new McpDomainError(
      'CONFLICT',
      'This quote has a recorded outcome. Create another quote for new terms.',
    );
  }
  if (!current && movingTo !== 'DRAFT') {
    throw new McpDomainError('INVALID_ARGUMENT', 'Create a draft quote before recording its status.');
  }
  if (current && current.status === 'SENT' && movingTo === 'DRAFT') {
    throw new McpDomainError('CONFLICT', 'Create a new draft when revising a sent quote.');
  }
  const changingTerms = [
    'customer_id',
    'lead_id',
    'booking_id',
    'title',
    'items',
    'currency',
    'valid_until',
  ].some((key) => Object.hasOwn(input, key));
  if (current && changingTerms && (current.status !== 'DRAFT' || movingTo !== 'DRAFT')) {
    throw new McpDomainError(
      'CONFLICT',
      'Edit the terms while it is a draft, then record the status in a separate operation.',
    );
  }
  const sale = saleFields.parse({
    customer_id: input.customer_id ?? current?.customerId,
    lead_id: input.lead_id === undefined ? (current?.leadId ?? null) : input.lead_id,
    booking_id: input.booking_id === undefined ? (current?.bookingId ?? null) : input.booking_id,
    title: input.title ?? current?.title,
    items: input.items ?? current?.items,
    currency: input.currency ?? current?.currency ?? 'INR',
  });
  const validUntil = input.valid_until === undefined ? iso(current?.validUntil) : input.valid_until;
  const now = new Date();
  if (validUntil && movingTo !== 'CANCELLED' && movingTo !== 'DECLINED' && new Date(validUntil) <= now) {
    throw new McpDomainError('INVALID_ARGUMENT', 'The quote validity date has passed.');
  }
  return {
    ...(await resolveSale(db, principal, sale)),
    valid_until: validUntil,
    status: movingTo,
  };
}

function invoiceFieldsFromRow(row: SalesInvoice): Omit<InvoiceData, 'quote_version'> {
  return {
    customer_id: row.customerId,
    customer_name: row.customerName,
    lead_id: row.leadId,
    booking_id: row.bookingId,
    quote_id: row.quoteId,
    seller_name: row.sellerName,
    seller_tax_id: row.sellerTaxId,
    title: row.title,
    items: lines.parse(row.items),
    amount_minor: row.amountMinor,
    currency: row.currency,
    issued_at: row.issuedAt.toISOString(),
    due_at: iso(row.dueAt),
  };
}

export async function linkedInvoices(db: McpDb, businessId: string, invoices: SalesInvoice[]) {
  const links = await db.salesInvoicePayment.findMany({
    where: { businessId, invoiceId: { in: invoices.map((invoice) => invoice.id) } },
  });
  const payments = await db.payment.findMany({
    where: { businessId, id: { in: links.map((link) => link.paymentId) } },
  });
  const byPayment = new Map(payments.map((payment) => [payment.id, payment]));
  const byInvoice = new Map<string, { payments: Payment[]; missing: string[] }>();
  for (const link of links) {
    const bucket = byInvoice.get(link.invoiceId) ?? { payments: [], missing: [] };
    const payment = byPayment.get(link.paymentId);
    if (payment) bucket.payments.push(payment);
    else bucket.missing.push(link.paymentId);
    byInvoice.set(link.invoiceId, bucket);
  }
  return invoices.map((invoice) => {
    const bucket = byInvoice.get(invoice.id);
    return {
      invoice,
      payments: bucket?.payments.filter((payment) => payment.currency === invoice.currency) ?? [],
      mismatched:
        bucket?.payments
          .filter((payment) => payment.currency !== invoice.currency)
          .map((payment) => payment.id) ?? [],
      missing: bucket?.missing ?? [],
    };
  });
}

function invoiceView(entry: Awaited<ReturnType<typeof linkedInvoices>>[number], principal: McpPrincipal) {
  const { invoice, payments, mismatched, missing } = entry;
  const fields = invoiceFieldsFromRow(invoice);
  if (!principal.scopes.includes('biz:customers:read')) fields.lead_id = null;
  if (!principal.scopes.includes('biz:bookings:read')) fields.booking_id = null;
  return {
    id: invoice.id,
    invoice_number: invoice.invoiceNumber,
    ...fields,
    ...invoiceTotals(invoice.amountMinor, payments),
    payments: payments.map((payment) => ({
      id: payment.id,
      receipt_number: payment.receiptNumber,
      status: payment.status,
      amount_minor: payment.amount,
      evidence: paymentEvidence(payment),
    })),
    missing_payment_ids: missing,
    currency_mismatch_payment_ids: mismatched,
    version: invoice.version,
  };
}

async function checkPaymentLinks(
  db: McpDb,
  principal: McpPrincipal,
  invoice: InvoiceData,
  invoiceId: string | undefined,
  paymentIds: string[],
) {
  if (new Set(paymentIds).size !== paymentIds.length) {
    throw new McpDomainError('INVALID_ARGUMENT', 'List each payment once.');
  }
  if (!paymentIds.length) return [];
  const businessId = principal.businessId;
  const [customer, payments, links, contexts, linkedCount] = await Promise.all([
    db.customer.findFirst({
      where: { businessId, id: invoice.customer_id },
      select: { name: true, phone: true },
    }),
    db.payment.findMany({ where: { businessId, id: { in: paymentIds } }, orderBy: { id: 'asc' } }),
    db.salesInvoicePayment.findMany({ where: { businessId, paymentId: { in: paymentIds } } }),
    db.salesPaymentContext.findMany({ where: { businessId, paymentId: { in: paymentIds } } }),
    invoiceId ? db.salesInvoicePayment.count({ where: { businessId, invoiceId } }) : 0,
  ]);
  const owner = found(customer, 'Customer');
  if (payments.length !== paymentIds.length)
    throw new McpDomainError('NOT_FOUND', 'A payment was not found in this business.');
  if (links.some((link) => link.invoiceId !== invoiceId)) {
    throw new McpDomainError('CONFLICT', 'A payment is already linked to a different invoice.');
  }
  if (
    contexts.some(
      (context) =>
        (context.customerId && context.customerId !== invoice.customer_id) ||
        (context.bookingId && invoice.booking_id && context.bookingId !== invoice.booking_id) ||
        (context.leadId && invoice.lead_id && context.leadId !== invoice.lead_id),
    )
  ) {
    throw new McpDomainError(
      'CONFLICT',
      'A selected payment already has different customer, booking or lead context.',
    );
  }
  if (linkedCount + payments.length - links.length > MAX_LINKS_PER_INVOICE) {
    throw new McpDomainError('INVALID_ARGUMENT', 'This invoice has reached its payment link limit.');
  }
  for (const payment of payments) {
    if (payment.currency !== invoice.currency) {
      throw new McpDomainError('INVALID_ARGUMENT', 'Every linked payment must use the invoice currency.');
    }
    if (!paymentPayerMatches(payment, owner))
      throw new McpDomainError('INVALID_ARGUMENT', 'A linked payment has a different payer.');
  }
  return payments;
}

function paymentSnapshots(payments: Payment[]) {
  return payments.map((payment) => ({ id: payment.id, updated_at: payment.updatedAt.toISOString() }));
}

function openReceivables(businessId: string, asOf: Date, input: z.infer<typeof invoiceList>) {
  return Prisma.sql`WITH OpenInvoices AS (
    SELECT invoice."id", invoice."currency", invoice."dueAt", invoice."updatedAt",
           invoice."amountMinor" - COALESCE(SUM(payment."amount"), 0) AS balance
    FROM "SalesInvoice" AS invoice
    LEFT JOIN "SalesInvoicePayment" AS link
      ON link."businessId" = invoice."businessId" AND link."invoiceId" = invoice."id"
    LEFT JOIN "Payment" AS payment
      ON payment."businessId" = link."businessId" AND payment."id" = link."paymentId"
      AND payment."currency" = invoice."currency" AND payment."status" = 'PAID'
    WHERE invoice."businessId" = ${businessId} AND invoice."issuedAt" <= ${asOf}
      ${input.customer_id ? Prisma.sql`AND invoice."customerId" = ${input.customer_id}` : Prisma.empty}
      ${input.currency ? Prisma.sql`AND invoice."currency" = ${input.currency}` : Prisma.empty}
    GROUP BY invoice."id"
    HAVING invoice."amountMinor" > COALESCE(SUM(payment."amount"), 0)
  )`;
}

function checkedCount(value: number | bigint) {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric))
    throw new McpDomainError('UNAVAILABLE', 'The balance exceeds the supported reporting range.');
  return numeric;
}

const quoteAction = 'SALES_QUOTE_SAVE';
const invoiceAction = 'SALES_INVOICE_SAVE';

export const invoicingMcp: McpModuleContribution = {
  mcpTools: [
    salesTool(quoteList, {
      name: 'list_quotes',
      description:
        'List the business quotes and their recorded outcomes. Use the quote ID and version to edit a draft or record an outcome.',
      scope: 'biz:billing:read',
      handler: async ({ prisma, principal }, args) => {
        const input = quoteList.parse(args);
        const rows = await prisma.salesQuote.findMany({
          where: {
            businessId: principal.businessId,
            status: input.status,
            customerId: input.customer_id,
            ...afterCursor(input.cursor),
          },
          orderBy: newestFirst,
          take: input.limit + 1,
        });
        const result = pageRows(rows, input.limit);
        return {
          quotes: result.rows.map((row) => quoteView(row, principal)),
          next_cursor: result.next_cursor,
        };
      },
    }),
    salesTool(quoteInput, {
      name: 'prepare_quote',
      description:
        'Preview a draft quote or record its sent, accepted, declined or cancelled status. Use quote_id and expected_version for changes. Commit only saves the record and sends nothing.',
      scope: 'biz:billing:write',
      requiredScopes: ['biz:billing:read', 'biz:customers:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = quoteInput.parse(args);
        const current = input.quote_id
          ? found(
              await prisma.salesQuote.findFirst({
                where: { businessId: principal.businessId, id: input.quote_id },
              }),
              'Quote',
            )
          : null;
        if (current && current.version !== input.expected_version) stale();
        if (!current && input.expected_version)
          throw new McpDomainError('INVALID_ARGUMENT', 'A version requires a quote ID.');
        const quote = await prepareQuoteData(prisma, principal, input, current);
        return prepareOperation({
          action: quoteAction,
          command: { existing: current ? { id: current.id, version: current.version } : null, quote },
          preview: {
            before: current ? quoteView(current, principal) : null,
            after: quote,
            acceptance_time: quote.status === 'ACCEPTED' ? 'at_confirmation' : null,
          },
          idempotencyKey: input.idempotency_key,
        });
      },
    }),
    salesTool(invoiceInput, {
      name: 'prepare_invoice',
      description:
        'Preview recording an invoice from an accepted quote or explicit line items. Provide invoice_id and version to attach payment IDs to an existing invoice. Each payment can belong to one invoice. Sends no invoice or payment request.',
      scope: 'biz:billing:write',
      requiredScopes: ['biz:billing:read', 'biz:customers:read'],
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const input = invoiceInput.parse(args);
        const businessId = principal.businessId;
        const current = input.invoice_id
          ? found(
              await prisma.salesInvoice.findFirst({ where: { businessId, id: input.invoice_id } }),
              'Invoice',
            )
          : null;
        if (current && current.version !== input.expected_version) stale();
        if (!current && input.expected_version)
          throw new McpDomainError('INVALID_ARGUMENT', 'A version requires an invoice ID.');
        const hasExplicitTerms = ['customer_id', 'lead_id', 'booking_id', 'title', 'items', 'currency'].some(
          (key) => Object.hasOwn(input, key),
        );
        if (
          current &&
          (hasExplicitTerms ||
            input.quote_id ||
            input.issued_at ||
            input.due_at !== undefined ||
            !input.payment_ids.length)
        ) {
          throw new McpDomainError(
            'INVALID_ARGUMENT',
            'Use an existing invoice ID only to attach payment records.',
          );
        }
        if (input.quote_id && hasExplicitTerms) {
          throw new McpDomainError(
            'INVALID_ARGUMENT',
            'Use the accepted quote terms or enter invoice terms, without combining them.',
          );
        }
        const quote = input.quote_id
          ? found(await prisma.salesQuote.findFirst({ where: { businessId, id: input.quote_id } }), 'Quote')
          : null;
        if (quote && quote.status !== 'ACCEPTED')
          throw new McpDomainError('CONFLICT', 'Record quote acceptance before invoicing it.');
        if (quote) {
          const existing = await prisma.salesInvoice.findFirst({
            where: { businessId, quoteId: quote.id },
            select: { id: true, invoiceNumber: true, version: true },
          });
          if (existing)
            return {
              status: 'already_exists',
              invoice_id: existing.id,
              invoice_number: existing.invoiceNumber,
              version: existing.version,
            };
        }
        let invoice: InvoiceData;
        if (current) {
          invoice = { ...invoiceFieldsFromRow(current), quote_version: null };
        } else {
          const sale = quote
            ? saleFields.parse({
                customer_id: quote.customerId,
                lead_id: quote.leadId,
                booking_id: quote.bookingId,
                title: quote.title,
                items: quote.items,
                currency: quote.currency,
              })
            : saleFields.parse({
                customer_id: input.customer_id,
                lead_id: input.lead_id ?? null,
                booking_id: input.booking_id ?? null,
                title: input.title,
                items: input.items,
                currency: input.currency ?? 'INR',
              });
          const terms = await resolveSale(prisma, principal, sale);
          const seller = found(
            await prisma.business.findFirst({
              where: { id: businessId },
              select: { name: true, taxNumber: true },
            }),
            'Business',
          );
          if (input.due_at && new Date(input.due_at) < (dateField(input.issued_at) ?? new Date())) {
            throw new McpDomainError('INVALID_ARGUMENT', 'The due date must be on or after the issue date.');
          }
          invoice = {
            ...terms,
            quote_id: quote?.id ?? null,
            quote_version: quote?.version ?? null,
            seller_name: seller.name,
            seller_tax_id: seller.taxNumber,
            issued_at: input.issued_at ?? null,
            due_at: input.due_at ?? null,
          };
        }
        const payments = await checkPaymentLinks(prisma, principal, invoice, current?.id, input.payment_ids);
        return prepareOperation({
          action: invoiceAction,
          command: {
            existing: current ? { id: current.id, version: current.version } : null,
            invoice,
            payment_snapshots: paymentSnapshots(payments),
          },
          preview: {
            invoice,
            invoice_number: current?.invoiceNumber ?? null,
            issue_time: invoice.issued_at ? 'explicit' : 'at_confirmation',
            payments_to_link: payments.map((payment) => ({
              id: payment.id,
              receipt_number: payment.receiptNumber,
              status: payment.status,
              amount_minor: payment.amount,
            })),
          },
          idempotencyKey: input.idempotency_key,
        });
      },
    }),
    salesTool(invoiceList, {
      name: 'list_invoices',
      description:
        'List invoices with explicit payment links, recorded collections and balances in minor units. Optionally filter by customer or currency.',
      scope: 'biz:billing:read',
      handler: async ({ prisma, principal }, args) => {
        const input = invoiceList.parse(args);
        const businessId = principal.businessId;
        const result = pageRows(
          await prisma.salesInvoice.findMany({
            where: {
              businessId,
              customerId: input.customer_id,
              currency: input.currency,
              ...afterCursor(input.cursor),
            },
            orderBy: newestFirst,
            take: input.limit + 1,
          }),
          input.limit,
        );
        return {
          invoices: (await linkedInvoices(prisma, businessId, result.rows)).map((entry) =>
            invoiceView(entry, principal),
          ),
          next_cursor: result.next_cursor,
        };
      },
    }),
    salesTool(invoiceList, {
      name: 'get_receivables',
      description:
        'Show per-currency totals for all matching open invoices and a page of the invoice balances. Pending payment links do not settle an invoice or create receivables.',
      scope: 'biz:billing:read',
      handler: async ({ prisma, principal }, args) => {
        const input = invoiceList.parse(args);
        const businessId = principal.businessId;
        const asOf = new Date();
        const cte = openReceivables(businessId, asOf, input);
        const cursor = pageCursor(input.cursor);
        return prisma.$transaction(async (tx) => {
          const totals = await tx.$queryRaw<
            Array<{
              currency: string;
              outstanding_minor: bigint | number;
              overdue_minor: bigint | number;
              invoice_count: bigint | number;
            }>
          >`
            ${cte} SELECT "currency", SUM(balance) AS outstanding_minor,
            SUM(CASE WHEN "dueAt" < ${asOf} THEN balance ELSE 0 END) AS overdue_minor,
            COUNT(*) AS invoice_count FROM OpenInvoices GROUP BY "currency" ORDER BY "currency"
          `;
          const ids = await tx.$queryRaw<Array<{ id: string }>>`
            ${cte} SELECT "id" FROM OpenInvoices
            ${cursor ? Prisma.sql`WHERE "updatedAt" < ${cursor.updatedAt} OR ("updatedAt" = ${cursor.updatedAt} AND "id" < ${cursor.id})` : Prisma.empty}
            ORDER BY "updatedAt" DESC, "id" DESC LIMIT ${input.limit + 1}
          `;
          const result = pageRows(
            await tx.salesInvoice.findMany({
              where: { businessId, id: { in: ids.map(({ id: invoiceId }) => invoiceId) } },
              orderBy: newestFirst,
            }),
            input.limit,
          );
          const entries = await linkedInvoices(tx, businessId, result.rows);
          return {
            as_of: iso(asOf),
            balance_basis: 'current_recorded_payment_status',
            totals_cover: 'all_matching_open_invoices',
            by_currency: totals.map((row) => ({
              currency: row.currency,
              outstanding_minor: checkedCount(row.outstanding_minor),
              overdue_minor: checkedCount(row.overdue_minor),
              invoice_count: checkedCount(row.invoice_count),
            })),
            invoices: entries.map((entry) => invoiceView(entry, principal)),
            next_cursor: result.next_cursor,
          };
        });
      },
    }),
  ],
  mcpOperations: [
    {
      action: quoteAction,
      scopes: writing,
      execute: async (tx, principal, raw) => {
        const { existing, quote } = quoteCommand.parse(raw);
        const businessId = principal.businessId;
        const checked = await resolveSale(tx, principal, quote);
        if (stableJson(quote) !== stableJson(checked)) stale();
        if (
          quote.valid_until &&
          ['DRAFT', 'SENT', 'ACCEPTED'].includes(quote.status) &&
          new Date(quote.valid_until) <= new Date()
        )
          stale();
        const data = {
          customerId: quote.customer_id,
          customerName: quote.customer_name,
          leadId: quote.lead_id,
          bookingId: quote.booking_id,
          title: quote.title,
          items: quote.items,
          amountMinor: quote.amount_minor,
          currency: quote.currency,
          status: quote.status,
          validUntil: dateField(quote.valid_until),
          acceptedAt: quote.status === 'ACCEPTED' ? new Date() : null,
          updatedBy: principal.subjectUserId,
        };
        if (existing) {
          const updated = await tx.salesQuote.updateMany({
            where: { businessId, ...existing },
            data: { ...data, version: { increment: 1 } },
          });
          if (updated.count !== 1) stale();
          return {
            quote: quoteView(
              found(await tx.salesQuote.findFirst({ where: { businessId, id: existing.id } }), 'Quote'),
              principal,
            ),
          };
        }
        return {
          quote: quoteView(
            await tx.salesQuote.create({ data: { ...data, businessId, createdBy: principal.subjectUserId } }),
            principal,
          ),
        };
      },
    },
    {
      action: invoiceAction,
      scopes: writing,
      execute: async (tx, principal, raw) => {
        const { existing, invoice, payment_snapshots } = invoiceCommand.parse(raw);
        const businessId = principal.businessId;
        let row: SalesInvoice;
        if (existing) {
          row = found(await tx.salesInvoice.findFirst({ where: { businessId, id: existing.id } }), 'Invoice');
          if (row.version !== existing.version) stale();
        } else {
          const checked = await resolveSale(tx, principal, invoice);
          if (stableJson(invoice) !== stableJson(checked)) stale();
          const seller = found(
            await tx.business.findFirst({
              where: { id: businessId },
              select: { name: true, taxNumber: true },
            }),
            'Business',
          );
          if (seller.name !== invoice.seller_name || seller.taxNumber !== invoice.seller_tax_id) stale();
          const issuedAt = dateField(invoice.issued_at) ?? new Date();
          const dueAt = dateField(invoice.due_at);
          if (dueAt && dueAt < issuedAt) stale();
          if (invoice.quote_id) {
            const quote = await tx.salesQuote.findFirst({
              where: {
                businessId,
                id: invoice.quote_id,
                status: 'ACCEPTED',
                version: invoice.quote_version ?? undefined,
              },
            });
            if (!quote) stale();
            const duplicate = await tx.salesInvoice.findFirst({
              where: { businessId, quoteId: invoice.quote_id },
            });
            if (duplicate)
              throw new McpDomainError(
                'CONFLICT',
                'This quote already has an invoice. Read the invoice again.',
              );
          }
          const counter = await tx.salesInvoiceCounter.upsert({
            where: { businessId },
            create: { businessId, lastSeq: 1 },
            update: { lastSeq: { increment: 1 } },
          });
          row = await tx.salesInvoice.create({
            data: {
              businessId,
              invoiceNumber: `INV-${counter.lastSeq}`,
              quoteId: invoice.quote_id,
              customerId: invoice.customer_id,
              customerName: invoice.customer_name,
              leadId: invoice.lead_id,
              bookingId: invoice.booking_id,
              sellerName: invoice.seller_name,
              sellerTaxId: invoice.seller_tax_id,
              title: invoice.title,
              items: invoice.items,
              amountMinor: invoice.amount_minor,
              currency: invoice.currency,
              issuedAt,
              dueAt,
              createdBy: principal.subjectUserId,
            },
          });
        }
        const payments = await checkPaymentLinks(
          tx,
          principal,
          invoice,
          row.id,
          payment_snapshots.map((payment) => payment.id),
        );
        if (stableJson(paymentSnapshots(payments)) !== stableJson(payment_snapshots)) stale();
        let linksCreated = 0;
        for (const payment of payments) {
          const current = await tx.salesInvoicePayment.findUnique({
            where: { businessId_paymentId: { businessId, paymentId: payment.id } },
          });
          if (!current) {
            await tx.salesInvoicePayment.create({
              data: {
                businessId,
                paymentId: payment.id,
                invoiceId: row.id,
                createdBy: principal.subjectUserId,
              },
            });
            linksCreated++;
          }
        }
        if (existing && linksCreated) {
          const updated = await tx.salesInvoice.updateMany({
            where: { businessId, ...existing },
            data: { version: { increment: 1 } },
          });
          if (updated.count !== 1) stale();
          row = found(await tx.salesInvoice.findFirst({ where: { businessId, id: row.id } }), 'Invoice');
        }
        const [entry] = await linkedInvoices(tx, businessId, [row]);
        return { invoice: invoiceView(found(entry ?? null, 'Invoice'), principal) };
      },
    },
  ],
};
