/**
 * Paid features (shared/features.ts): onboarding checkout → Razorpay order → feature switched on for
 * FEATURE_TERM_DAYS. The business pays D10 Lite here (not its own customers; that is service.ts).
 *
 * Activation runs from two places and is idempotent: the checkout success callback (signature + payment
 * fetched server-side) and the `payment.captured` / `order.paid` webhook. Only the CREATED → PAID
 * transition extends terms, so a replay or both paths together extend once.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import {
  FEATURE_TERM_DAYS,
  FEATURES,
  getFeature,
  isFeatureId,
  type FeatureId,
} from '../../../shared/features';
import {
  createRazorpayOrder,
  fetchRazorpayPayment,
  formatNotes,
  RazorpayApiError,
  readRazorpayCredentials,
  verifyCheckoutSignature,
} from './razorpay';
import { PaymentsError } from './service';

type Db = PrismaClient | Prisma.TransactionClient;
const DAY_MS = 86_400_000;

/** Feature ids whose paid term covers `at`. */
export async function activeFeatureIds(db: Db, businessId: string, at = new Date()): Promise<FeatureId[]> {
  const rows = await db.businessFeature.findMany({
    where: { businessId, paidThrough: { gt: at } },
    select: { featureId: true },
  });
  return rows.map((r) => r.featureId).filter(isFeatureId);
}

export async function hasFeature(db: Db, businessId: string, featureId: FeatureId, at = new Date()) {
  const row = await db.businessFeature.findUnique({
    where: { businessId_featureId: { businessId, featureId } },
    select: { paidThrough: true },
  });
  return !!row && row.paidThrough > at;
}

export interface FeatureStatus {
  id: FeatureId;
  name: string;
  description: string;
  icon: string;
  priceMinor: number;
  comingSoon: boolean;
  active: boolean;
  paidThrough: string | null;
}

export async function featureStatuses(db: Db, businessId: string | null): Promise<FeatureStatus[]> {
  const rows = businessId
    ? await db.businessFeature.findMany({
        where: { businessId },
        select: { featureId: true, paidThrough: true },
      })
    : [];
  const now = new Date();
  const through = new Map(rows.map((r) => [r.featureId, r.paidThrough]));
  return FEATURES.map((f) => {
    const paidThrough = through.get(f.id) ?? null;
    return {
      id: f.id,
      name: f.name,
      description: f.description,
      icon: f.icon,
      priceMinor: f.priceMinor,
      comingSoon: !!f.comingSoon,
      active: !!paidThrough && paidThrough > now,
      paidThrough: paidThrough?.toISOString() ?? null,
    };
  });
}

const orderFeatures = (value: unknown): FeatureId[] =>
  Array.isArray(value) ? value.filter((v): v is FeatureId => typeof v === 'string' && isFeatureId(v)) : [];

/** Side effects of a feature turning on. Website: publish the auto-built site when it has an address. */
async function onActivated(tx: Prisma.TransactionClient, businessId: string, features: FeatureId[]) {
  if (features.includes('website')) {
    const business = await tx.business.findUnique({
      where: { id: businessId },
      select: { publicSlug: true },
    });
    if (business?.publicSlug)
      await tx.businessWebsite.updateMany({
        where: { businessId, published: false },
        data: { published: true, publishedAt: new Date() },
      });
  }
}

export class FeatureBillingService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Owner-only: creates the Razorpay order for the chosen features. */
  async createCheckout(businessId: string, userId: string, requested: string[]) {
    const ids = [...new Set(requested)];
    if (!ids.length) throw new PaymentsError(400, 'Choose at least one feature');
    const features = ids.map((id) => getFeature(id));
    if (features.some((f) => !f || f.comingSoon))
      throw new PaymentsError(400, 'One of those features is not available yet');
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, name: true, userId: true, phone: true, user: { select: { email: true } } },
    });
    if (!business) throw new PaymentsError(404, 'Business not found');
    if (business.userId !== userId) throw new PaymentsError(403, 'Only the business owner can buy features');

    const credentials = readRazorpayCredentials();
    if (!credentials) throw new PaymentsError(503, 'Online payments not configured');

    const amountMinor = features.reduce((sum, f) => sum + f!.priceMinor, 0);
    const featureIds = features.map((f) => f!.id);
    let order;
    try {
      order = await createRazorpayOrder(credentials, {
        amount: amountMinor,
        currency: 'INR',
        receipt: `feat_${Date.now().toString(36)}`,
        notes: formatNotes({ d10_business_id: businessId, d10_features: featureIds.join(',') }),
      });
    } catch (error) {
      if (error instanceof RazorpayApiError) {
        console.error('[features] order failed', error.statusCode, error.code);
        throw new PaymentsError(502, 'Could not start the payment. Please try again.');
      }
      throw error;
    }
    await this.prisma.featureOrder.create({
      data: {
        businessId,
        userId,
        features: featureIds,
        amountMinor,
        currency: 'INR',
        razorpayOrderId: order.id,
      },
    });
    return {
      orderId: order.id,
      keyId: credentials.keyId,
      amount: amountMinor,
      currency: 'INR',
      features: featureIds,
      businessName: business.name,
      // No contact prefill: Business.phone is the public listing number (often from Google), not the payer, and
      // Razorpay sends its login OTP to the prefilled contact. The owner types their own number in checkout.
      prefill: { email: business.user.email },
    };
  }

  /** Checkout success callback. Verifies the signature and the payment itself before activating. */
  async verifyCheckout(
    businessId: string,
    input: { orderId: string; paymentId: string; signature: string },
  ): Promise<FeatureStatus[]> {
    const credentials = readRazorpayCredentials();
    if (!credentials) throw new PaymentsError(503, 'Online payments not configured');
    const order = await this.prisma.featureOrder.findUnique({ where: { razorpayOrderId: input.orderId } });
    if (!order || order.businessId !== businessId) throw new PaymentsError(404, 'Order not found');
    if (!verifyCheckoutSignature(input.orderId, input.paymentId, input.signature, credentials.keySecret))
      throw new PaymentsError(400, 'Payment could not be verified');
    if (order.status !== 'PAID') {
      const payment = await fetchRazorpayPayment(credentials, input.paymentId).catch(() => null);
      if (
        !payment ||
        payment.order_id !== order.razorpayOrderId ||
        payment.amount < order.amountMinor ||
        payment.currency !== order.currency ||
        !['authorized', 'captured'].includes(payment.status)
      )
        throw new PaymentsError(400, 'Payment could not be verified');
      await this.markPaid(order.razorpayOrderId, input.paymentId);
    }
    return featureStatuses(this.prisma, businessId);
  }

  /** CREATED → PAID once, then extend every feature in the order from max(now, paidThrough). */
  async markPaid(razorpayOrderId: string, paymentId: string | null): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.featureOrder.findUnique({ where: { razorpayOrderId } });
      if (!order) return false;
      const now = new Date();
      const claimed = await tx.featureOrder.updateMany({
        where: { id: order.id, status: { not: 'PAID' } },
        data: { status: 'PAID', paidAt: now, ...(paymentId ? { razorpayPaymentId: paymentId } : {}) },
      });
      if (claimed.count !== 1) return false;
      const features = orderFeatures(order.features);
      for (const featureId of features) {
        const existing = await tx.businessFeature.findUnique({
          where: { businessId_featureId: { businessId: order.businessId, featureId } },
        });
        const from = existing && existing.paidThrough > now ? existing.paidThrough : now;
        const paidThrough = new Date(from.getTime() + FEATURE_TERM_DAYS * DAY_MS);
        await tx.businessFeature.upsert({
          where: { businessId_featureId: { businessId: order.businessId, featureId } },
          create: { businessId: order.businessId, featureId, paidThrough, lastOrderId: order.id },
          update: { paidThrough, lastOrderId: order.id },
        });
      }
      await onActivated(tx, order.businessId, features);
      return true;
    });
  }

  /**
   * Razorpay webhook (signature already verified). Returns null when the event is not about a feature
   * order, so the customer-payments handler can take it.
   */
  async handleWebhook(event: unknown): Promise<{ handled: boolean; reason?: string } | null> {
    const body = (event ?? {}) as { event?: unknown; payload?: any };
    const name = typeof body.event === 'string' ? body.event : '';
    const payment = body.payload?.payment?.entity;
    const orderId =
      (typeof payment?.order_id === 'string' && payment.order_id) ||
      (typeof body.payload?.order?.entity?.id === 'string' && body.payload.order.entity.id) ||
      null;
    if (!orderId) return null;
    const order = await this.prisma.featureOrder.findUnique({ where: { razorpayOrderId: orderId } });
    if (!order) return null;
    if (name === 'payment.failed') {
      await this.prisma.featureOrder.updateMany({
        where: { id: order.id, status: 'CREATED' },
        data: { status: 'FAILED' },
      });
      return { handled: true };
    }
    if (name !== 'payment.captured' && name !== 'order.paid')
      return { handled: false, reason: `ignored ${name}` };
    const amount = Number(payment?.amount ?? body.payload?.order?.entity?.amount_paid ?? NaN);
    if (!Number.isFinite(amount) || amount < order.amountMinor) {
      console.error('[features:webhook] amount mismatch', order.id);
      return { handled: false, reason: 'amount mismatch' };
    }
    const paymentId = typeof payment?.id === 'string' ? payment.id : null;
    return { handled: await this.markPaid(orderId, paymentId) };
  }
}

/** Marks a paid feature's post-checkout setup step as done (no-op when the feature is not active). */
export async function completeFeatureSetup(db: Db, businessId: string, featureId: FeatureId) {
  await db.businessFeature.updateMany({
    where: { businessId, featureId, paidThrough: { gt: new Date() }, setupCompletedAt: null },
    data: { setupCompletedAt: new Date() },
  });
}
