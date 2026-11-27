/**
 * HTTP surface for the calling module.
 *
 * createCallingRouter → /api/calls (user JWT). Reference: calling-service src/app.ts
 * `/v1/tenants/:tenantId/calls*`, with tenancy taken from the signed-in user's business instead of a
 * platform key + external tenant id (as D10's routes/calls.ts does before calling the service).
 *
 * createCallingWebhookRouter → /api/calls/webhooks (provider events). Reference auth model: the
 * `/v1` platform bearer key (src/auth.ts) and `/internal/*` bearer callback tokens — a shared
 * secret in `Authorization: Bearer <CALLING_WEBHOOK_SECRET>`, compared in constant time.
 * Disabled (503) when the secret is unset, like the reference's disabled LiveKit webhook.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import { CALL_STATUSES } from './call-types';
import { CallingError, CallingService, type CallingServiceOptions } from './service';

export interface CallingRouterOptions extends CallingServiceOptions {
  /** Share one service (and provider) between the two routers. */
  service?: CallingService;
}

const CallStatusSchema = z.enum(CALL_STATUSES);

const StartCallBody = z.object({
  to: z.string().trim().min(3).max(32),
  displayName: z.string().trim().max(200).optional(),
  /** Spoken to the callee on answer (Gemini TTS). */
  message: z.string().trim().min(1).max(1200).optional(),
});

const ListCallsQuery = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  direction: z.enum(['INBOUND', 'OUTBOUND']).optional(),
  status: CallStatusSchema.optional(),
});

const ProviderEventBody = z
  .object({
    eventId: z.string().trim().min(1).max(200),
    type: z.string().trim().min(1).max(100),
    callId: z.string().trim().min(1).max(200).optional(),
    providerCallId: z.string().trim().min(1).max(200).optional(),
    status: CallStatusSchema.optional(),
    occurredAt: z.coerce.date().optional(),
    providerStatus: z.string().trim().max(100).optional(),
    disconnectCode: z.string().trim().max(100).optional(),
    disconnectReason: z
      .enum([
        'LOCAL_HANGUP',
        'REMOTE_HANGUP',
        'CALLER_CANCELLED',
        'DECLINED',
        'BUSY',
        'NO_ANSWER',
        'NETWORK_FAILURE',
        'PROVIDER_FAILURE',
        'UNKNOWN',
      ])
      .optional(),
    endedBy: z.enum(['LOCAL', 'REMOTE', 'PROVIDER', 'SYSTEM', 'UNKNOWN']).optional(),
    failureReason: z.string().trim().max(500).optional(),
    recordingObjectKey: z.string().trim().max(500).optional(),
  })
  .refine((body) => body.callId || body.providerCallId, 'callId or providerCallId is required')
  .refine((body) => body.status || body.disconnectCode !== undefined, 'status or disconnectCode is required');

function sendError(res: Response, error: unknown) {
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: 'Invalid request', details: z.treeifyError(error) });
    return;
  }
  const status = error instanceof CallingError ? error.status : 500;
  if (status >= 500) console.error('[calling]', error);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : (error as Error).message });
}

function idempotencyKey(req: Request): string | undefined {
  const value = req.headers['idempotency-key'];
  return typeof value === 'string' && value.trim().length >= 8 ? value.trim().slice(0, 200) : undefined;
}

/** The user's primary business, falling back to the oldest business they own. */
async function resolveBusinessId(prisma: PrismaClient, userId: string): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      businessId: true,
      businesses: { select: { id: true }, orderBy: { createdAt: 'asc' }, take: 1 },
    },
  });
  if (!user) throw new CallingError(401, 'Unauthorized');
  const businessId = user.businessId ?? user.businesses[0]?.id;
  if (!businessId) throw new CallingError(400, 'Set up your business first.');
  return businessId;
}

export function createCallingRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  options: CallingRouterOptions = {},
) {
  const router = Router();
  const service = options.service ?? new CallingService(prisma, options);
  // Per-route (not router.use) so a /api/calls mount never shadows /api/calls/webhooks.
  const requireAuth = requireUserAuth(jwtSecret);

  router.get('/', requireAuth, async (req: Request, res: Response) => {
    try {
      const businessId = await resolveBusinessId(prisma, (req as UserAuthedRequest).userId);
      res.json(await service.listCalls(businessId, ListCallsQuery.parse(req.query)));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/:id', requireAuth, async (req: Request, res: Response) => {
    try {
      const businessId = await resolveBusinessId(prisma, (req as UserAuthedRequest).userId);
      res.json({ call: await service.getCall(businessId, String(req.params.id)) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/', requireAuth, async (req: Request, res: Response) => {
    try {
      const userId = (req as UserAuthedRequest).userId;
      const businessId = await resolveBusinessId(prisma, userId);
      const body = StartCallBody.parse(req.body ?? {});
      const call = await service.startOutboundCall({
        businessId,
        actorUserId: userId,
        to: body.to,
        displayName: body.displayName,
        idempotencyKey: idempotencyKey(req),
        message: body.message,
      });
      res.status(201).json({ call });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}

const digest = (value: string) => createHash('sha256').update(value).digest();

export function createCallingWebhookRouter(prisma: PrismaClient, options: CallingRouterOptions = {}) {
  const router = Router();
  const service = options.service ?? new CallingService(prisma, options);

  router.use(express.json({ limit: '64kb' }));
  router.use((req: Request, res: Response, next) => {
    const secret = process.env.CALLING_WEBHOOK_SECRET?.trim();
    if (!secret) {
      res.status(503).json({ error: 'Calling webhooks are disabled' });
      return;
    }
    const auth = req.headers.authorization;
    const presented = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!presented || !timingSafeEqual(digest(presented), digest(secret))) {
      res.status(401).json({ error: 'Invalid webhook credential' });
      return;
    }
    next();
  });

  router.post('/', async (req: Request, res: Response) => {
    try {
      const { eventId, ...body } = ProviderEventBody.parse(req.body ?? {});
      const result = await service.recordProviderEvent({ providerEventId: eventId, ...body });
      res.status(result.duplicate ? 200 : 202).json(result);
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
