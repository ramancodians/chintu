import '@/lib/chintu-core';
import { createHttpClient } from '@chintu/core';
import type { FeatureId } from '@shared/features';

// Typed client for backend/modules/payments/features-router.ts (/api/billing).
const api = createHttpClient({ basePath: '/api/billing', auth: true });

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

export interface FeatureCheckout {
  orderId: string;
  keyId: string;
  amount: number;
  currency: string;
  features: FeatureId[];
  businessName: string;
  prefill: { email?: string; contact?: string };
}

export const billingApi = {
  features: () => api.get<{ features: FeatureStatus[] }>('/features').then((r) => r.data.features),
  checkout: (features: FeatureId[]) =>
    api.post<FeatureCheckout>('/checkout', { features }).then((r) => r.data),
  verify: (body: { orderId: string; paymentId: string; signature: string }) =>
    api.post<{ features: FeatureStatus[] }>('/checkout/verify', body).then((r) => r.data.features),
};

interface RazorpaySuccess {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => {
      open: () => void;
      on: (e: string, cb: () => void) => void;
    };
  }
}

let checkoutScript: Promise<void> | null = null;
function loadCheckoutJs(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  checkoutScript ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = () => resolve();
    script.onerror = () => {
      checkoutScript = null;
      reject(new Error('Razorpay could not load. Check your connection and try again.'));
    };
    document.body.appendChild(script);
  });
  return checkoutScript;
}

/** Opens Razorpay Checkout for an order. Resolves with the signed result, or null if the user closed it. */
export async function payWithRazorpay(order: FeatureCheckout): Promise<RazorpaySuccess | null> {
  await loadCheckoutJs();
  return new Promise((resolve) => {
    const rzp = new window.Razorpay!({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: order.currency,
      name: 'Chintu',
      description: `${order.businessName}: ${order.features.length} feature${order.features.length === 1 ? '' : 's'}`,
      prefill: order.prefill,
      theme: { color: '#405ce6' },
      handler: (result: RazorpaySuccess) => resolve(result),
      modal: { ondismiss: () => resolve(null) },
    });
    rzp.on('payment.failed', () => undefined); // Checkout shows the failure and lets the user retry.
    rzp.open();
  });
}
