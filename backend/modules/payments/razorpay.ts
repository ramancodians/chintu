import { createHmac, timingSafeEqual } from 'node:crypto';

// Razorpay over plain REST (fetch + Basic auth) — no SDK dependency.
// Ported from labdash-app services/razorpay.ts (credentials read lazily, notes
// normalised to strings, constant-time HMAC comparison).

const RAZORPAY_API = 'https://api.razorpay.com/v1';
const REQUEST_TIMEOUT_MS = 15_000;

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

/** Null when RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are unset, so startup never crashes. */
export function readRazorpayCredentials(env: NodeJS.ProcessEnv = process.env): RazorpayCredentials | null {
  const keyId = env.RAZORPAY_KEY_ID?.trim();
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}

export function readWebhookSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.RAZORPAY_WEBHOOK_SECRET?.trim() || null;
}

export type RazorpayNotes = Record<string, string>;

/** Drops empty values and stringifies the rest (Razorpay rejects non-string notes). */
export function formatNotes(notes: Record<string, string | number | null | undefined>): RazorpayNotes {
  return Object.fromEntries(
    Object.entries(notes)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => [key, String(value)]),
  );
}

export interface CreatePaymentLinkInput {
  amount: number;
  currency: string;
  description?: string;
  /** Our Payment id; Razorpay echoes it back on the link entity. Max 40 chars. */
  referenceId: string;
  customer: { name?: string; contact?: string };
  notifySms: boolean;
  notes: RazorpayNotes;
  callbackUrl?: string;
}

export interface RazorpayPaymentLinkEntity {
  id: string;
  short_url: string;
  status: string;
  amount: number;
  currency: string;
  reference_id?: string | null;
  notes?: RazorpayNotes | unknown[] | null;
}

export class RazorpayApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string | undefined,
    description: string,
  ) {
    super(description);
    this.name = 'RazorpayApiError';
  }
}

async function razorpayRequest<T>(
  credentials: RazorpayCredentials,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const auth = Buffer.from(`${credentials.keyId}:${credentials.keySecret}`).toString('base64');
  const response = await fetch(`${RAZORPAY_API}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    throw new RazorpayApiError(
      response.status,
      json?.error?.code,
      json?.error?.description || `Razorpay request failed (${response.status})`,
    );
  }
  return json as T;
}

/** POST /v1/payment_links — a hosted page the customer pays on (UPI, card, netbanking). */
export function createRazorpayPaymentLink(
  credentials: RazorpayCredentials,
  input: CreatePaymentLinkInput,
): Promise<RazorpayPaymentLinkEntity> {
  const customer = formatNotes({ name: input.customer.name, contact: input.customer.contact });
  return razorpayRequest<RazorpayPaymentLinkEntity>(credentials, 'POST', '/payment_links', {
    amount: input.amount,
    currency: input.currency,
    accept_partial: false,
    description: input.description,
    reference_id: input.referenceId,
    ...(Object.keys(customer).length > 0 ? { customer } : {}),
    notify: { sms: input.notifySms && Boolean(customer.contact), email: false },
    reminder_enable: input.notifySms,
    notes: input.notes,
    ...(input.callbackUrl ? { callback_url: input.callbackUrl, callback_method: 'get' } : {}),
  });
}

export function hmacSha256Hex(payload: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/** Webhook: HMAC-SHA256 over the exact raw body bytes, compared in constant time. */
export function verifyWebhookSignature(
  rawBody: Buffer | string,
  signature: string | undefined | null,
  secret: string,
): boolean {
  if (!secret || typeof signature !== 'string' || signature.length === 0) return false;
  const expected = Buffer.from(hmacSha256Hex(rawBody, secret), 'utf8');
  const received = Buffer.from(signature, 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export interface RazorpayOrderEntity {
  id: string;
  amount: number;
  currency: string;
  status: string;
  receipt?: string | null;
}

/** POST /v1/orders — the order Razorpay Checkout (checkout.js) pays. */
export function createRazorpayOrder(
  credentials: RazorpayCredentials,
  input: { amount: number; currency: string; receipt: string; notes: RazorpayNotes },
): Promise<RazorpayOrderEntity> {
  return razorpayRequest<RazorpayOrderEntity>(credentials, 'POST', '/orders', {
    amount: input.amount,
    currency: input.currency,
    receipt: input.receipt,
    notes: input.notes,
  });
}

/** Checkout success handler: HMAC-SHA256 of `order_id|payment_id` with the key secret, constant time. */
export function verifyCheckoutSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  keySecret: string,
): boolean {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expected = Buffer.from(hmacSha256Hex(`${orderId}|${paymentId}`, keySecret), 'utf8');
  const received = Buffer.from(signature, 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export interface RazorpayPaymentEntity {
  id: string;
  order_id?: string | null;
  amount: number;
  currency: string;
  status: string;
}

/** GET /v1/payments/:id — confirms a checkout payment's order, amount and status server-side. */
export function fetchRazorpayPayment(
  credentials: RazorpayCredentials,
  paymentId: string,
): Promise<RazorpayPaymentEntity> {
  return razorpayRequest<RazorpayPaymentEntity>(
    credentials,
    'GET',
    `/payments/${encodeURIComponent(paymentId)}`,
  );
}
