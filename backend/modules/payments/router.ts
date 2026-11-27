import express, { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { readWebhookSecret, verifyWebhookSignature } from './razorpay';
import { PAYMENT_MODES, PAYMENT_STATUSES, PaymentsError, PaymentsService } from './service';
import { FeatureBillingService } from './features';

const modeSchema = z.enum(PAYMENT_MODES);
const statusSchema = z.enum(PAYMENT_STATUSES);
/** Paise. Capped at ₹1 crore to catch rupee/paise mix-ups. */
const amountSchema = z.number().int().positive().max(1_000_000_000);
const currencySchema = z
  .string()
  .trim()
  .length(3)
  .transform((value) => value.toUpperCase());
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const dateSchema = z.coerce.date();

const listQuerySchema = z.object({
  mode: modeSchema.optional(),
  status: statusSchema.optional(),
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  q: z.string().trim().max(200).optional(),
  customerId: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).optional(),
});

/** The payer is a customer: give payerName (+ payerPhone), or customerId to fill them from the Customer. */
const payerFields = {
  customerId: z.string().min(1).max(200).optional(),
  payerName: z.string().trim().min(1).max(200).optional(),
};
const needsPayer = (body: { customerId?: string; payerName?: string }) =>
  Boolean(body.customerId || body.payerName);
const payerMessage = { message: 'Give the payer name or a customer', path: ['payerName'] };

const recordSchema = z
  .object({
    amount: amountSchema,
    currency: currencySchema.optional(),
    mode: modeSchema,
    ...payerFields,
    payerPhone: optionalText(32),
    reference: optionalText(200),
    notes: optionalText(2000),
    paidAt: dateSchema.optional(),
  })
  .refine(needsPayer, payerMessage);

const updateSchema = z.object({
  amount: amountSchema.optional(),
  mode: modeSchema.optional(),
  status: statusSchema.optional(),
  payerName: z.string().trim().min(1).max(200).optional(),
  payerPhone: optionalText(32),
  reference: optionalText(200),
  notes: optionalText(2000),
  paidAt: dateSchema.nullable().optional(),
});

const linkSchema = z
  .object({
    amount: amountSchema,
    currency: currencySchema.optional(),
    ...payerFields,
    payerPhone: optionalText(32),
    reference: optionalText(200),
    notes: optionalText(2000),
    description: optionalText(200),
    notifySms: z.boolean().optional(),
  })
  .refine(needsPayer, payerMessage);

/** The user's primary business (User.businessId), else the oldest business they own. */
async function primaryBusinessId(prisma: PrismaClient, userId: string): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      businessId: true,
      businesses: { select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 },
    },
  });
  return user?.businessId ?? user?.businesses[0]?.id ?? null;
}

type IdRequest = Request<{ id: string }>;

/** Express 5 forwards rejections; this turns PaymentsError into its HTTP status. */
function handle<R extends Request>(fn: (req: R, res: Response) => Promise<void>) {
  return async (req: R, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof PaymentsError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  };
}

/**
 * Mounted at /api/payments. Every route is scoped to the caller's primary
 * business (User.businessId, else the oldest business they own).
 */
export function createPaymentsRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  service: PaymentsService = new PaymentsService(prisma),
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  async function resolveBusiness(
    req: Request,
    res: Response,
  ): Promise<{ userId: string; businessId: string } | null> {
    const userId = (req as UserAuthedRequest).userId;
    const businessId = await primaryBusinessId(prisma, userId);
    if (!businessId) {
      res.status(403).json({ error: 'Set up your business first.' });
      return null;
    }
    return { userId, businessId };
  }

  router.get(
    '/',
    handle(async (req, res) => {
      const query = listQuerySchema.safeParse(req.query);
      if (!query.success) {
        res.status(400).json({ error: 'Invalid query', issues: query.error.issues });
        return;
      }
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      res.json(await service.listPayments(ctx.businessId, query.data));
    }),
  );

  router.post(
    '/',
    handle(async (req, res) => {
      const body = recordSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'Invalid payment', issues: body.error.issues });
        return;
      }
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      res.status(201).json({ payment: await service.recordPayment(ctx.businessId, ctx.userId, body.data) });
    }),
  );

  router.post(
    '/links',
    handle(async (req, res) => {
      const body = linkSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'Invalid payment link', issues: body.error.issues });
        return;
      }
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      res
        .status(201)
        .json({ payment: await service.createPaymentLink(ctx.businessId, ctx.userId, body.data) });
    }),
  );

  router.get(
    '/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      const payment = await service.getPayment(ctx.businessId, req.params.id);
      if (!payment) {
        res.status(404).json({ error: 'Payment not found' });
        return;
      }
      res.json({ payment });
    }),
  );

  router.get(
    '/:id/receipt',
    handle(async (req: IdRequest, res) => {
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      res.json({ receipt: await service.getReceipt(ctx.businessId, req.params.id) });
    }),
  );

  router.put(
    '/:id',
    handle(async (req: IdRequest, res) => {
      const body = updateSchema.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: 'Invalid payment', issues: body.error.issues });
        return;
      }
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      res.json({ payment: await service.updatePayment(ctx.businessId, req.params.id, body.data) });
    }),
  );

  router.delete(
    '/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await resolveBusiness(req, res);
      if (!ctx) return;
      await service.deletePayment(ctx.businessId, req.params.id);
      res.json({ success: true });
    }),
  );

  return router;
}

/**
 * Mounted at /api/payments/webhooks/razorpay. Authenticated by X-Razorpay-Signature
 * (HMAC-SHA256 of the raw body with RAZORPAY_WEBHOOK_SECRET), not a user JWT.
 *
 * Must be mounted BEFORE `app.use(express.json())` (which would consume the body
 * this router needs raw) and before the /api/payments router (whose JWT guard
 * would otherwise answer 401).
 */
export function createPaymentsWebhookRouter(
  prisma: PrismaClient,
  service: PaymentsService = new PaymentsService(prisma),
  features: FeatureBillingService = new FeatureBillingService(prisma),
): Router {
  const router = Router();

  router.post('/', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res, next) => {
    try {
      const secret = readWebhookSecret();
      if (!secret) {
        res.status(503).json({ error: 'Webhook not configured' });
        return;
      }
      const raw = Buffer.isBuffer(req.body) ? req.body : null;
      if (!raw) {
        console.error('[payments:webhook] raw body missing — mount before express.json()');
        res.status(500).json({ error: 'Webhook misconfigured' });
        return;
      }
      if (!verifyWebhookSignature(raw, req.header('x-razorpay-signature'), secret)) {
        res.status(400).json({ error: 'Invalid signature' });
        return;
      }
      let event: unknown;
      try {
        event = JSON.parse(raw.toString('utf8'));
      } catch {
        res.status(400).json({ error: 'Invalid JSON' });
        return;
      }
      // Feature checkout orders (the business paying D10 Lite) first; else a customer payment link.
      const result = (await features.handleWebhook(event)) ?? (await service.handleWebhook(event));
      res.json({ status: 'ok', ...result });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
