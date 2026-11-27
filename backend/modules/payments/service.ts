import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../lib/prisma';
import type { Payment, PaymentMode, PaymentStatus, Prisma } from '../../generated/prisma/client';
import {
  createRazorpayPaymentLink,
  formatNotes,
  RazorpayApiError,
  readRazorpayCredentials,
  type RazorpayCredentials,
} from './razorpay';

// Ported from labdash-app controllers/payments.ts (record / update / list / delete / receipt)
// and controllers/razorpay.ts (webhook → mark paid). Labdash's invoice recalculation and
// audit log are dropped: lite has no invoices table. The payer is a customer of the business, kept as
// plain fields (payerName / payerPhone). A caller may pass `customerId` instead: the payer fields are
// filled from that Customer (Payment has no customerId column; the link is by name/phone).

export const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE', 'OTHER'] as const;
export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] as const;

/** Carries an HTTP status so the router can answer without guessing. */
export class PaymentsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentsError';
  }
}

/** Payer as given by a caller: explicit fields, a Customer id, or both (explicit fields win). */
export interface PayerInput {
  customerId?: string | null;
  payerName?: string | null;
  payerPhone?: string | null;
}

export interface RecordPaymentInput extends PayerInput {
  amount: number;
  currency?: string;
  mode: PaymentMode;
  payerPhone?: string | null;
  reference?: string | null;
  notes?: string | null;
  paidAt?: Date;
}

export interface UpdatePaymentInput {
  amount?: number;
  mode?: PaymentMode;
  status?: PaymentStatus;
  payerName?: string;
  payerPhone?: string | null;
  reference?: string | null;
  notes?: string | null;
  paidAt?: Date | null;
}

export interface ListPaymentsOptions {
  mode?: PaymentMode;
  status?: PaymentStatus;
  /** Inclusive lower bound on createdAt. */
  from?: Date;
  /** Inclusive upper bound on createdAt. */
  to?: Date;
  /** Matches payer name/phone, receipt number or reference. */
  q?: string;
  /** Payments whose payer matches this Customer (by phone when it has one, else by name). */
  customerId?: string;
  limit?: number;
  /** Payment id to continue after (the previous page's `nextCursor`). */
  cursor?: string;
}

export interface PaymentsSummary {
  count: number;
  paidAmount: number;
  paidCount: number;
  pendingAmount: number;
  pendingCount: number;
  refundedAmount: number;
  failedCount: number;
  /** PAID amount per mode. */
  byMode: Partial<Record<PaymentMode, number>>;
}

export interface CreatePaymentLinkInput extends PayerInput {
  amount: number;
  currency?: string;
  reference?: string | null;
  notes?: string | null;
  description?: string | null;
  /** Ask Razorpay to SMS the link to payerPhone. */
  notifySms?: boolean;
}

export interface PaymentReceipt {
  paymentId: string;
  receiptNumber: string;
  issuedAt: string;
  amount: number;
  currency: string;
  mode: PaymentMode;
  status: PaymentStatus;
  payer: { name: string; phone: string | null };
  reference: string | null;
  notes: string | null;
  provider: string | null;
  providerPaymentId: string | null;
  business: {
    name: string;
    address: string | null;
    phone: string | null;
    email: string | null;
    taxNumber: string | null;
    registrationNumber: string | null;
  } | null;
  recordedBy: string | null;
}

export interface WebhookResult {
  handled: boolean;
  paymentId?: string;
  status?: PaymentStatus;
  reason?: string;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** Razorpay's minimum for INR. */
const MIN_ONLINE_AMOUNT = 100;
const PROVIDER = 'razorpay';

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

function emptyToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

type Tx = Prisma.TransactionClient;
type CustomerDb = Pick<Tx, 'customer'>;

async function findCustomer(db: CustomerDb, businessId: string, customerId: string) {
  const customer = await db.customer.findFirst({
    where: { id: customerId, businessId },
    select: { id: true, name: true, phone: true },
  });
  if (!customer) throw new PaymentsError(404, 'Customer not found');
  return customer;
}

/**
 * Resolve the payer's name/phone: explicit fields win, the Customer (when `customerId` is given,
 * scoped to the business) fills the rest. Throws 400 when there is no name at all.
 */
export async function resolvePayer(
  db: CustomerDb,
  businessId: string,
  input: PayerInput,
): Promise<{ payerName: string; payerPhone: string | null; customerId: string | null }> {
  const customer = input.customerId ? await findCustomer(db, businessId, input.customerId) : null;
  const payerName = input.payerName?.trim() || customer?.name || '';
  if (!payerName) throw new PaymentsError(400, 'Give the payer name or a customer');
  const payerPhone =
    input.payerPhone !== undefined ? (emptyToNull(input.payerPhone) ?? null) : (customer?.phone ?? null);
  return { payerName, payerPhone, customerId: customer?.id ?? null };
}

/** Where-clause matching payments made by a Customer (no FK: by phone, else by exact name). */
export async function customerPaymentFilter(
  db: CustomerDb,
  businessId: string,
  customerId: string,
): Promise<Prisma.PaymentWhereInput> {
  const customer = await findCustomer(db, businessId, customerId);
  return customer.phone ? { payerPhone: customer.phone } : { payerName: customer.name };
}

export interface PaymentsServiceOptions {
  /** Override for tests; defaults to reading RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET on each call. */
  credentials?: () => RazorpayCredentials | null;
  /** Where Razorpay sends the customer after paying (optional). */
  callbackUrl?: string;
}

export class PaymentsService {
  private readonly credentials: () => RazorpayCredentials | null;
  private readonly callbackUrl?: string;

  constructor(
    private readonly prisma: PrismaClient,
    options: PaymentsServiceOptions = {},
  ) {
    this.credentials = options.credentials ?? (() => readRazorpayCredentials());
    this.callbackUrl = options.callbackUrl;
  }

  /** Next per-business receipt number. Must run inside the transaction that inserts the payment. */
  private async nextReceipt(
    tx: Tx,
    businessId: string,
  ): Promise<{ receiptNumber: string; receiptSeq: number }> {
    const counter = await tx.paymentReceiptCounter.upsert({
      where: { businessId },
      create: { businessId, lastSeq: 1 },
      update: { lastSeq: { increment: 1 } },
    });
    return { receiptSeq: counter.lastSeq, receiptNumber: `PAY-${counter.lastSeq}` };
  }

  /** labdash POST /payment/record: a manual collection, PAID immediately. */
  async recordPayment(businessId: string, userId: string, input: RecordPaymentInput): Promise<Payment> {
    if (!Number.isInteger(input.amount) || input.amount <= 0) {
      throw new PaymentsError(400, 'Amount should be greater than zero');
    }
    const payer = await resolvePayer(this.prisma, businessId, input);
    return this.prisma.$transaction(async (tx) => {
      const receipt = await this.nextReceipt(tx, businessId);
      return tx.payment.create({
        data: {
          businessId,
          createdByUserId: userId,
          amount: input.amount,
          currency: input.currency ?? 'INR',
          mode: input.mode,
          status: 'PAID',
          payerName: payer.payerName,
          payerPhone: payer.payerPhone,
          reference: emptyToNull(input.reference) ?? null,
          notes: emptyToNull(input.notes) ?? null,
          paidAt: input.paidAt ?? new Date(),
          ...receipt,
        },
      });
    });
  }

  async getPayment(businessId: string, id: string): Promise<Payment | null> {
    return this.prisma.payment.findFirst({ where: { id, businessId } });
  }

  private async requirePayment(businessId: string, id: string): Promise<Payment> {
    const payment = await this.getPayment(businessId, id);
    if (!payment) throw new PaymentsError(404, 'Payment not found');
    return payment;
  }

  /** labdash PUT /payment/:collectionId. Online payments keep their provider-owned fields. */
  async updatePayment(businessId: string, id: string, input: UpdatePaymentInput): Promise<Payment> {
    const payment = await this.requirePayment(businessId, id);
    const data: Prisma.PaymentUpdateInput = {};

    if (payment.provider) {
      if (input.amount !== undefined || input.mode !== undefined || input.paidAt !== undefined) {
        throw new PaymentsError(409, 'Amount, mode and paid date of an online payment cannot be changed');
      }
      // A provider payment may only be marked REFUNDED by hand (refunds happen in the Razorpay dashboard).
      if (input.status !== undefined && input.status !== payment.status && input.status !== 'REFUNDED') {
        throw new PaymentsError(
          409,
          'Online payment status is set by Razorpay; only REFUNDED can be set manually',
        );
      }
    }

    if (input.amount !== undefined) {
      if (!Number.isInteger(input.amount) || input.amount <= 0) {
        throw new PaymentsError(400, 'Amount should be greater than zero');
      }
      data.amount = input.amount;
    }
    if (input.mode !== undefined) data.mode = input.mode;
    if (input.status !== undefined) {
      data.status = input.status;
      if (input.status === 'PAID' && !payment.paidAt && input.paidAt === undefined) data.paidAt = new Date();
    }
    if (input.paidAt !== undefined) data.paidAt = input.paidAt;
    if (input.payerName !== undefined) data.payerName = input.payerName.trim();
    if (input.payerPhone !== undefined) data.payerPhone = emptyToNull(input.payerPhone);
    if (input.reference !== undefined) data.reference = emptyToNull(input.reference);
    if (input.notes !== undefined) data.notes = emptyToNull(input.notes);

    if (Object.keys(data).length === 0) throw new PaymentsError(400, 'No valid fields provided for update');
    return this.prisma.payment.update({ where: { id: payment.id }, data });
  }

  /** labdash DELETE /payment/:collectionId. A captured online payment must be refunded, not deleted. */
  async deletePayment(businessId: string, id: string): Promise<void> {
    const payment = await this.requirePayment(businessId, id);
    if (payment.provider && payment.status === 'PAID') {
      throw new PaymentsError(409, 'A paid online payment cannot be deleted; mark it refunded instead');
    }
    await this.prisma.payment.delete({ where: { id: payment.id } });
  }

  private async buildWhere(
    businessId: string,
    options: ListPaymentsOptions,
  ): Promise<Prisma.PaymentWhereInput> {
    const where: Prisma.PaymentWhereInput = { businessId };
    if (options.customerId) {
      where.AND = [await customerPaymentFilter(this.prisma, businessId, options.customerId)];
    }
    if (options.mode) where.mode = options.mode;
    if (options.status) where.status = options.status;
    if (options.from || options.to) {
      where.createdAt = {
        ...(options.from ? { gte: options.from } : {}),
        ...(options.to ? { lte: options.to } : {}),
      };
    }
    const q = options.q?.trim();
    if (q) {
      where.OR = [
        { payerName: { contains: q, mode: 'insensitive' } },
        { payerPhone: { contains: q, mode: 'insensitive' } },
        { receiptNumber: { contains: q, mode: 'insensitive' } },
        { reference: { contains: q, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  /** labdash GET /payment/all-payments + /list + /ledger/collections, with cursor pagination and totals. */
  async listPayments(
    businessId: string,
    options: ListPaymentsOptions = {},
  ): Promise<{ payments: Payment[]; nextCursor: string | null; summary: PaymentsSummary }> {
    const limit = clampLimit(options.limit);
    const where = await this.buildWhere(businessId, options);

    const [rows, grouped] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      }),
      this.prisma.payment.groupBy({
        by: ['status', 'mode'],
        where,
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);

    const hasMore = rows.length > limit;
    const payments = hasMore ? rows.slice(0, limit) : rows;

    const summary: PaymentsSummary = {
      count: 0,
      paidAmount: 0,
      paidCount: 0,
      pendingAmount: 0,
      pendingCount: 0,
      refundedAmount: 0,
      failedCount: 0,
      byMode: {},
    };
    for (const group of grouped) {
      const amount = group._sum.amount ?? 0;
      const count = group._count._all;
      summary.count += count;
      if (group.status === 'PAID') {
        summary.paidAmount += amount;
        summary.paidCount += count;
        summary.byMode[group.mode] = (summary.byMode[group.mode] ?? 0) + amount;
      } else if (group.status === 'PENDING') {
        summary.pendingAmount += amount;
        summary.pendingCount += count;
      } else if (group.status === 'REFUNDED') {
        summary.refundedAmount += amount;
      } else if (group.status === 'FAILED') {
        summary.failedCount += count;
      }
    }

    return { payments, nextCursor: hasMore ? (payments.at(-1)?.id ?? null) : null, summary };
  }

  /**
   * A Razorpay payment link (labdash controllers/invoice.ts online payment + services/razorpay.ts).
   * The link is created first, keyed by a pre-generated Payment id, so a Razorpay failure
   * never burns a receipt number.
   */
  async createPaymentLink(
    businessId: string,
    userId: string,
    input: CreatePaymentLinkInput,
  ): Promise<Payment> {
    const credentials = this.credentials();
    if (!credentials) throw new PaymentsError(503, 'Online payments not configured');
    if (!Number.isInteger(input.amount) || input.amount < MIN_ONLINE_AMOUNT) {
      throw new PaymentsError(400, 'Online payments must be at least ₹1.00');
    }
    const payer = await resolvePayer(this.prisma, businessId, input);
    const currency = input.currency ?? 'INR';
    const id = randomUUID();
    const reference = emptyToNull(input.reference) ?? null;

    let link;
    try {
      link = await createRazorpayPaymentLink(credentials, {
        amount: input.amount,
        currency,
        description: emptyToNull(input.description) ?? reference ?? undefined,
        referenceId: id,
        customer: { name: payer.payerName, contact: payer.payerPhone ?? undefined },
        notifySms: input.notifySms ?? false,
        notes: formatNotes({ d10_payment_id: id, business_id: businessId, reference }),
        callbackUrl: this.callbackUrl,
      });
    } catch (error) {
      if (error instanceof RazorpayApiError) {
        console.error('[payments] razorpay payment link failed', error.statusCode, error.code, error.message);
        throw new PaymentsError(502, `Razorpay: ${error.message}`);
      }
      throw error;
    }

    return this.prisma.$transaction(async (tx) => {
      const receipt = await this.nextReceipt(tx, businessId);
      return tx.payment.create({
        data: {
          id,
          businessId,
          createdByUserId: userId,
          amount: input.amount,
          currency,
          mode: 'ONLINE',
          status: 'PENDING',
          payerName: payer.payerName,
          payerPhone: payer.payerPhone,
          reference,
          notes: emptyToNull(input.notes) ?? null,
          provider: PROVIDER,
          providerOrderId: link.id,
          paymentLinkUrl: link.short_url,
          ...receipt,
        },
      });
    });
  }

  /** labdash GET /payment/receipt/:paymentId, as JSON (no PDF). */
  async getReceipt(businessId: string, id: string): Promise<PaymentReceipt> {
    const payment = await this.requirePayment(businessId, id);
    if (payment.status !== 'PAID' && payment.status !== 'REFUNDED') {
      throw new PaymentsError(409, 'A receipt is only available once the payment is paid');
    }
    const [business, user] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          name: true,
          address: true,
          phone: true,
          email: true,
          taxNumber: true,
          registrationNumber: true,
        },
      }),
      this.prisma.user.findUnique({
        where: { id: payment.createdByUserId },
        select: { firstName: true, lastName: true, email: true },
      }),
    ]);
    const recordedBy = user
      ? [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email
      : null;

    return {
      paymentId: payment.id,
      receiptNumber: payment.receiptNumber,
      issuedAt: (payment.paidAt ?? payment.createdAt).toISOString(),
      amount: payment.amount,
      currency: payment.currency,
      mode: payment.mode,
      status: payment.status,
      payer: { name: payment.payerName, phone: payment.payerPhone },
      reference: payment.reference,
      notes: payment.notes,
      provider: payment.provider,
      providerPaymentId: payment.providerPaymentId,
      business,
      recordedBy,
    };
  }

  /**
   * Razorpay webhook event (signature already verified). Idempotent: replays of an event
   * that was already applied are no-ops. Unknown payments are acknowledged, not retried.
   */
  async handleWebhook(event: unknown): Promise<WebhookResult> {
    const body = (event ?? {}) as { event?: unknown; payload?: any };
    const name = typeof body.event === 'string' ? body.event : '';
    const linkEntity = body.payload?.payment_link?.entity;
    const paymentEntity = body.payload?.payment?.entity;

    if (name !== 'payment_link.paid' && name !== 'payment.captured' && !name.startsWith('payment_link.')) {
      return { handled: false, reason: `ignored event ${name || '(none)'}` };
    }

    const payment = await this.findWebhookPayment(linkEntity, paymentEntity);
    if (!payment) return { handled: false, reason: 'payment not found' };

    if (name === 'payment_link.expired' || name === 'payment_link.cancelled') {
      const result = await this.prisma.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: { status: 'FAILED' },
      });
      return { handled: result.count > 0, paymentId: payment.id, status: 'FAILED' };
    }
    if (name !== 'payment_link.paid' && name !== 'payment.captured') {
      return { handled: false, reason: `ignored event ${name}` };
    }

    const paidAmount = Number(paymentEntity?.amount ?? linkEntity?.amount_paid ?? NaN);
    const paidCurrency = String(paymentEntity?.currency ?? linkEntity?.currency ?? payment.currency);
    if (!Number.isFinite(paidAmount) || paidAmount < payment.amount || paidCurrency !== payment.currency) {
      console.error('[payments:webhook] amount/currency mismatch', payment.id, paidAmount, paidCurrency);
      return { handled: false, paymentId: payment.id, reason: 'amount mismatch' };
    }

    const providerPaymentId = typeof paymentEntity?.id === 'string' ? paymentEntity.id : undefined;
    const capturedAt =
      typeof paymentEntity?.created_at === 'number' ? new Date(paymentEntity.created_at * 1000) : new Date();

    // Only PENDING/FAILED rows move to PAID; a second delivery finds nothing to update.
    const result = await this.prisma.payment.updateMany({
      where: { id: payment.id, status: { in: ['PENDING', 'FAILED'] } },
      data: {
        status: 'PAID',
        paidAt: capturedAt,
        ...(providerPaymentId && !payment.providerPaymentId ? { providerPaymentId } : {}),
      },
    });
    return { handled: result.count > 0, paymentId: payment.id, status: 'PAID' };
  }

  private async findWebhookPayment(linkEntity: any, paymentEntity: any): Promise<Payment | null> {
    const linkId = typeof linkEntity?.id === 'string' ? linkEntity.id : null;
    if (linkId) {
      const byLink = await this.prisma.payment.findUnique({ where: { providerOrderId: linkId } });
      if (byLink) return byLink;
    }
    const providerPaymentId = typeof paymentEntity?.id === 'string' ? paymentEntity.id : null;
    if (providerPaymentId) {
      const byPayment = await this.prisma.payment.findUnique({ where: { providerPaymentId } });
      if (byPayment) return byPayment;
    }
    // payment.captured for a link payment carries the link's notes / reference.
    const notes = paymentEntity?.notes && !Array.isArray(paymentEntity.notes) ? paymentEntity.notes : {};
    const ourId =
      (typeof notes.d10_payment_id === 'string' && notes.d10_payment_id) ||
      (typeof linkEntity?.reference_id === 'string' && linkEntity.reference_id) ||
      null;
    if (ourId) {
      const byId = await this.prisma.payment.findUnique({ where: { id: ourId } });
      if (byId?.provider === PROVIDER) return byId;
    }
    return null;
  }
}
