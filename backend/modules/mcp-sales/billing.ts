import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Payment } from '../../generated/prisma/client';
import {
  McpDomainError,
  type McpDb,
  type McpModuleContribution,
  type McpOperationHandler,
} from '../mcp/contracts';
import { accountingCsv, paymentEvidence } from './billing-calculations';
import { currency, invoicingMcp, linkedInvoices } from './invoicing';
import { paymentContextView } from './payment-context';
import { dateRange, found, id, idempotencyKey, iso, salesTool, stale, timestamp } from './shared';

const dateFields = { from: timestamp, to: timestamp, currency: currency.optional() };
const datesInput = z.object(dateFields).strict();
const paymentStatusInput = z.object({ payment_id: id }).strict();
const issuesInput = z.object({ limit: z.number().int().min(1).max(50).default(20) }).strict();
const exportFormat = z.enum(['PAYMENTS', 'INVOICES']);
const exportData = z.object({ ...dateFields, dataset: exportFormat }).strict();
const exportInput = exportData.extend(idempotencyKey).strict();
const exportCommand = exportData.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const exportAction = 'SALES_ACCOUNTING_EXPORT';
const exportScopes = ['biz:billing:read', 'biz:billing:write'] satisfies McpOperationHandler['scopes'];
const MAX_EXPORT_ROWS = 250;

function statusView(row: Payment) {
  return {
    id: row.id,
    receipt_number: row.receiptNumber,
    status: row.status,
    amount_minor: row.amount,
    currency: row.currency,
    mode: row.mode,
    payment_evidence: paymentEvidence(row),
    provider: row.provider,
    payer_name: row.payerName,
    reference: row.reference,
    paid_at: iso(row.paidAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
    payment_link_url: row.status === 'PENDING' ? row.paymentLinkUrl : null,
    failure_reason: row.status === 'FAILED' ? 'provider_reason_not_recorded' : null,
  };
}

async function accountingExport(db: McpDb, businessId: string, input: z.infer<typeof exportData>) {
  const range = dateRange(input.from, input.to);
  const where = { businessId, currency: input.currency };
  if (input.dataset === 'PAYMENTS') {
    const payments = await db.payment.findMany({
      where: { ...where, createdAt: range },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: MAX_EXPORT_ROWS + 1,
    });
    assertExportSize(payments.length);
    const associations = await db.salesInvoicePayment.findMany({
      where: { businessId, paymentId: { in: payments.map((payment) => payment.id) } },
      select: { paymentId: true, invoice: { select: { invoiceNumber: true } } },
    });
    const invoiceNumbers = new Map(
      associations.map((association) => [association.paymentId, association.invoice.invoiceNumber]),
    );
    const headers = [
      'payment_id',
      'receipt_number',
      'invoice_number',
      'created_at_utc',
      'paid_at_utc',
      'payer',
      'status',
      'mode',
      'payment_evidence',
      'provider',
      'currency',
      'amount_minor',
      'reference',
    ];
    const rows = payments.map((payment) => [
      payment.id,
      payment.receiptNumber,
      invoiceNumbers.get(payment.id) ?? null,
      iso(payment.createdAt),
      iso(payment.paidAt),
      payment.payerName,
      payment.status,
      payment.mode,
      paymentEvidence(payment),
      payment.provider,
      payment.currency,
      payment.amount,
      payment.reference,
    ]);
    return {
      count: payments.length,
      content: accountingCsv([headers, ...rows]),
      date_basis: 'payment_created_at',
    };
  }
  const invoices = await db.salesInvoice.findMany({
    where: { ...where, issuedAt: range },
    orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
    take: MAX_EXPORT_ROWS + 1,
  });
  assertExportSize(invoices.length);
  const headers = [
    'invoice_id',
    'invoice_number',
    'issued_at_utc',
    'due_at_utc',
    'customer',
    'title',
    'currency',
    'amount_minor',
  ];
  const rows = invoices.map((invoice) => [
    invoice.id,
    invoice.invoiceNumber,
    iso(invoice.issuedAt),
    iso(invoice.dueAt),
    invoice.customerName,
    invoice.title,
    invoice.currency,
    invoice.amountMinor,
  ]);
  return {
    count: invoices.length,
    content: accountingCsv([headers, ...rows]),
    date_basis: 'invoice_issued_at',
  };
}

function assertExportSize(count: number) {
  if (count > MAX_EXPORT_ROWS) {
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      `Choose a date range with at most ${MAX_EXPORT_ROWS} records.`,
    );
  }
}

function fingerprint(content: string) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export const billingMcp: McpModuleContribution = {
  mcpTools: [
    ...invoicingMcp.mcpTools,
    salesTool(paymentStatusInput, {
      name: 'get_payment_status',
      description:
        'Read the saved payment outcome by payment ID, including whether it was recorded manually or confirmed by the provider. Shows a pending link as a payment request.',
      scope: 'biz:billing:read',
      handler: async ({ prisma, principal }, args) => {
        const { payment_id: paymentId } = paymentStatusInput.parse(args);
        const businessId = principal.businessId;
        const where = { businessId_paymentId: { businessId, paymentId } };
        const [payment, link, direct] = await Promise.all([
          prisma.payment.findFirst({ where: { businessId, id: paymentId } }),
          prisma.salesInvoicePayment.findUnique({
            where,
            select: {
              invoiceId: true,
              invoice: { select: { customerId: true, bookingId: true, leadId: true } },
            },
          }),
          prisma.salesPaymentContext.findUnique({ where }),
        ]);
        const context = direct && (direct.bookingId || direct.leadId) ? direct : link?.invoice;
        return {
          payment: statusView(found(payment, 'Payment')),
          invoice_id: link?.invoiceId ?? null,
          context: context ? paymentContextView(context, principal) : null,
          status_source: 'local_payment_ledger',
        };
      },
    }),
    salesTool(datesInput, {
      name: 'get_cash_summary',
      description:
        'Summarize collected payments by currency and distinguish manual amounts, provider-confirmed amounts, current refunds and pending payment requests. The date range for a collection is based on its original paid date.',
      scope: 'biz:billing:read',
      handler: async ({ prisma, principal }, args) => {
        const input = datesInput.parse(args);
        const range = dateRange(input.from, input.to);
        const [rows, verified] = await prisma.$transaction([
          prisma.payment.groupBy({
            by: ['currency', 'status', 'provider'],
            where: {
              businessId: principal.businessId,
              currency: input.currency,
              OR: [
                { status: { in: ['PAID', 'REFUNDED'] }, paidAt: range },
                { status: 'PENDING', provider: { not: null }, createdAt: range },
              ],
            },
            _sum: { amount: true },
            _count: { _all: true },
          }),
          prisma.payment.groupBy({
            by: ['currency'],
            where: {
              businessId: principal.businessId,
              currency: input.currency,
              status: 'PAID',
              paidAt: range,
              provider: { not: null },
              providerPaymentId: { not: null },
            },
            _sum: { amount: true },
          }),
        ]);
        const verifiedByCurrency = new Map(verified.map((row) => [row.currency, row._sum.amount ?? 0]));
        const totals = new Map<
          string,
          {
            currency: string;
            collected_minor: number;
            collected_count: number;
            manual_entries_minor: number;
            provider_confirmed_minor: number;
            unverified_provider_records_minor: number;
            recorded_refunded_minor: number;
            pending_requests_minor: number;
          }
        >();
        for (const row of rows) {
          const total = totals.get(row.currency) ?? {
            currency: row.currency,
            collected_minor: 0,
            collected_count: 0,
            manual_entries_minor: 0,
            provider_confirmed_minor: verifiedByCurrency.get(row.currency) ?? 0,
            unverified_provider_records_minor: 0,
            recorded_refunded_minor: 0,
            pending_requests_minor: 0,
          };
          const value = row._sum.amount ?? 0;
          if (row.status === 'PAID') {
            total.collected_minor += value;
            total.collected_count += row._count._all;
            if (!row.provider) total.manual_entries_minor += value;
          } else if (row.status === 'REFUNDED') total.recorded_refunded_minor += value;
          else if (row.status === 'PENDING') total.pending_requests_minor += value;
          totals.set(row.currency, total);
        }
        const byCurrency = [...totals.values()].map((row) => ({
          ...row,
          unverified_provider_records_minor:
            row.collected_minor - row.manual_entries_minor - row.provider_confirmed_minor,
        }));
        return {
          window: { from: input.from, to: input.to },
          by_currency: byCurrency,
          basis: {
            collections: 'current_status_by_original_paid_at',
            refunds: 'refunded_records_by_original_paid_at',
            pending_requests: 'current_pending_provider_requests_by_created_at',
          },
          excludes: ['expenses', 'bank_balances', 'payment_processing_fees'],
        };
      },
    }),
    salesTool(issuesInput, {
      name: 'list_accounting_sync_issues',
      description:
        'Show bookkeeping readiness and flag missing invoice links or provider references found in recent records. Accounting currently supports a manual CSV export.',
      scope: 'biz:billing:read',
      handler: async ({ prisma, principal }, args) => {
        const { limit } = issuesInput.parse(args);
        const businessId = principal.businessId;
        const [invoices, unverified] = await Promise.all([
          prisma.salesInvoice.findMany({
            where: { businessId },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
          }),
          prisma.payment.findMany({
            where: { businessId, provider: { not: null }, status: 'PAID', providerPaymentId: null },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            select: { id: true, receiptNumber: true },
          }),
        ]);
        const entries = await linkedInvoices(prisma, businessId, invoices.slice(0, limit));
        const records = entries.flatMap(({ invoice, missing, mismatched }) => [
          ...missing.map((paymentId) => ({
            code: 'LINKED_PAYMENT_MISSING',
            invoice_id: invoice.id,
            payment_id: paymentId,
          })),
          ...mismatched.map((paymentId) => ({
            code: 'LINKED_PAYMENT_CURRENCY_MISMATCH',
            invoice_id: invoice.id,
            payment_id: paymentId,
          })),
        ]);
        const issues = [
          ...records,
          ...unverified.slice(0, limit).map((payment) => ({
            code: 'MISSING_PROVIDER_PAYMENT_ID',
            payment_id: payment.id,
            receipt_number: payment.receiptNumber,
          })),
        ];
        return {
          sync_status: 'NO_ACCOUNTING_PROVIDER_CONNECTED',
          available_export: 'prepare_accounting_export',
          invoices_checked: entries.length,
          issues: issues.slice(0, limit),
          truncated: invoices.length > limit || unverified.length > limit || issues.length > limit,
        };
      },
    }),
    salesTool(exportInput, {
      name: 'prepare_accounting_export',
      description:
        'Owner only. Preview an accounting CSV for payments or invoices within a date range and optional currency. Commit returns CSV text in the current client. No external upload or sync.',
      scope: 'biz:billing:write',
      requiredScopes: ['biz:billing:read'],
      ownerOnly: true,
      change: true,
      handler: async ({ prisma, principal, prepareOperation }, args) => {
        const { idempotency_key: idempotencyKey, ...input } = exportInput.parse(args);
        const exportFile = await accountingExport(prisma, principal.businessId, input);
        return prepareOperation({
          action: exportAction,
          command: { ...input, fingerprint: fingerprint(exportFile.content) },
          preview: {
            ...input,
            row_count: exportFile.count,
            date_basis: exportFile.date_basis,
            destination: 'this_MCP_client',
            format: 'text/csv',
          },
          idempotencyKey,
        });
      },
    }),
  ],
  mcpOperations: [
    ...(invoicingMcp.mcpOperations ?? []),
    {
      action: exportAction,
      ownerOnly: true,
      scopes: exportScopes,
      execute: async (tx, principal, raw) => {
        const { fingerprint: expected, ...input } = exportCommand.parse(raw);
        const exportFile = await accountingExport(tx, principal.businessId, input);
        if (fingerprint(exportFile.content) !== expected) stale();
        return {
          filename: `d10-${input.dataset.toLowerCase()}-${input.from.slice(0, 10)}.csv`,
          mime_type: 'text/csv; charset=utf-8',
          content: exportFile.content,
          row_count: exportFile.count,
          date_basis: exportFile.date_basis,
        };
      },
    },
  ],
};
