import { selectedWorkspace } from '../../middleware/selected-workspace';
import express, { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { PrismaClient } from '../../lib/prisma';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import type { WhatsAppProviders } from './channels/whatsapp';
import type { WhatsAppInboundSink } from './channels/whatsapp-sink';
import { createWhatsAppFlowsRouter } from './whatsapp-flows-router';
import { WhatsAppFlowError, WhatsAppFlowManager } from './whatsapp-flows';
import { normalizeWhatsAppWebhook, verifySignature, type JsonObject } from './channels/whatsapp-meta';
import { WhatsAppOnboardingConflictError } from './channels/whatsapp-meta-accounts';
import {
  assertIanaTimezone,
  createSignupState,
  MetaOnboardingError,
  verifySignupState,
} from './channels/whatsapp-meta-onboarding';

// Connection settings for both WhatsApp providers, mounted at /api/messages/whatsapp.
// Ported from ../d10/backend/routes/whatsapp-web.ts (status/start/disconnect) and
// ../d10/backend/routes/whatsapp-accounts.ts (signup-url/connect/callback/status/disconnect).
// Adapted: tenant = the business the signed-in user owns (D10: clinic owner); D10's templates,
// health, status-post and account-sync endpoints are not ported.

const SignupUrlQuery = z.object({ timezone: z.string().min(1).max(255) });
const CallbackQuery = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(8192),
  wabaId: z.string().min(1).max(255).optional(),
  phoneNumberId: z.string().min(1).max(255).optional(),
});
const ConnectBody = z.object({
  code: z.string().min(1).max(4096),
  state: z.string().min(1).max(8192),
  timezone: z.string().min(1).max(255),
  wabaId: z.string().min(1).max(255).optional(),
  phoneNumberId: z.string().min(1).max(255).optional(),
});

export function createWhatsAppRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  providers: WhatsAppProviders,
): Router {
  const router = Router();
  const { web, meta, config } = providers;
  const auth = requireUserAuth(jwtSecret);

  /** Connecting a number is an owner action: the primary business if owned, else the oldest owned. */
  async function ownedBusinessId(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { businessId: true } });
    const business = await prisma.business.findFirst({
      where: { userId, ...(user?.businessId ? { id: user.businessId } : {}) },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (business) return business.id;
    const oldest = await prisma.business.findFirst({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    return oldest?.id ?? null;
  }

  async function scope(req: Request, res: Response): Promise<{ userId: string; businessId: string } | null> {
    const userId = (req as UserAuthedRequest).userId;
    const businessId = await ownedBusinessId(userId);
    if (!businessId) {
      res
        .status(404)
        .json({ error: 'Only the business owner can manage WhatsApp. Set up your business first.' });
      return null;
    }
    if (!selectedWorkspace(req, res, businessId)) return null;
    return { userId, businessId };
  }

  router.use(
    '/meta/flows',
    auth,
    createWhatsAppFlowsRouter(async (req, res) => {
      const ctx = await scope(req, res);
      if (!ctx) return null;
      const account = await meta.status(ctx.businessId);
      if (
        !account ||
        account.status !== 'CONNECTED' ||
        (account.tokenExpiresAt && account.tokenExpiresAt <= new Date())
      ) {
        throw new WhatsAppFlowError(409, 'Connect an active WhatsApp Business (Meta) account first.');
      }

      // Flows belong to the WABA rather than to an individual phone number.
      const shared = await prisma.whatsAppAccount.findFirst({
        where: { wabaId: account.wabaId, businessId: { not: ctx.businessId }, status: 'CONNECTED' },
        select: { id: true },
      });
      if (shared)
        throw new WhatsAppFlowError(
          409,
          'Flow management requires a WhatsApp Business account dedicated to this business.',
        );

      let credentials;
      try {
        credentials = await meta.credentialsFor(ctx.businessId);
      } catch {
        throw new WhatsAppFlowError(409, 'Reconnect the WhatsApp Business account.');
      }
      if (
        !credentials ||
        credentials.wabaId !== account.wabaId ||
        credentials.phoneNumberId !== account.phoneNumberId
      ) {
        throw new WhatsAppFlowError(409, 'The connected WhatsApp Business account changed.');
      }
      return new WhatsAppFlowManager({
        wabaId: account.wabaId,
        accessToken: credentials.accessToken,
        graphApiVersion: config.graphApiVersion,
      });
    }),
  );

  // ── WhatsApp Web (Baileys QR) ────────────────────────────────────────────
  router.get('/web/status', auth, async (req, res) => {
    const ctx = await scope(req, res);
    if (!ctx) return;
    res.setHeader('Cache-Control', 'no-store');
    res.json(await web.status(ctx.businessId));
  });

  router.post('/web/start', auth, async (req, res) => {
    const ctx = await scope(req, res);
    if (!ctx) return;
    try {
      res.json(await web.start(ctx.businessId));
    } catch (error) {
      res
        .status(503)
        .json({ error: error instanceof Error ? error.message : 'Unable to start WhatsApp Web.' });
    }
  });

  router.post('/web/disconnect', auth, async (req, res) => {
    const ctx = await scope(req, res);
    if (!ctx) return;
    await web.disconnect(ctx.businessId);
    res.status(204).end();
  });

  // ── Meta WhatsApp Business (Embedded Signup) ─────────────────────────────
  router.get('/meta/signup-url', auth, async (req, res) => {
    const parsed = SignupUrlQuery.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const timezone = assertIanaTimezone(parsed.data.timezone);
      const ctx = await scope(req, res);
      if (!ctx) return;
      const appId = requiredEnv(config.appId, 'WHATSAPP_META_APP_ID');
      const configId = requiredEnv(config.configId, 'WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID');
      const redirectUri = requiredEnv(config.redirectUri, 'WHATSAPP_EMBEDDED_SIGNUP_REDIRECT_URI');
      const state = createSignupState(
        { businessId: ctx.businessId, userId: ctx.userId, timezone },
        jwtSecret,
      );
      const params = new URLSearchParams({
        client_id: appId,
        config_id: configId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'whatsapp_business_management,whatsapp_business_messaging',
        state,
      });
      res.json({
        url: `https://www.facebook.com/${normalizeVersion(config.graphApiVersion)}/dialog/oauth?${params.toString()}`,
        state,
        expiresInSeconds: 900,
      });
    } catch (error) {
      sendSafeError(res, error);
    }
  });

  router.post('/meta/connect', auth, async (req, res) => {
    const parsed = ConnectBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const timezone = assertIanaTimezone(parsed.data.timezone);
      const ctx = await scope(req, res);
      if (!ctx) return;
      const state = verifySignupState(parsed.data.state, jwtSecret);
      if (state.userId !== ctx.userId || state.businessId !== ctx.businessId || state.timezone !== timezone) {
        res.status(403).json({ error: 'Signup state does not match the authenticated business or timezone' });
        return;
      }
      const account = await meta.connect({
        businessId: ctx.businessId,
        userId: ctx.userId,
        code: parsed.data.code,
        timezone,
        wabaId: parsed.data.wabaId,
        phoneNumberId: parsed.data.phoneNumberId,
      });
      res.status(201).json({ account });
    } catch (error) {
      sendSafeError(res, error);
    }
  });

  // Meta redirects here outside the authenticated browser session. The signed,
  // short-lived state is therefore the authorization boundary for this endpoint.
  router.get('/meta/callback', async (req, res) => {
    const parsed = CallbackQuery.safeParse(req.query);
    if (!parsed.success) {
      sendCallbackPage(
        res,
        400,
        'WhatsApp connection could not be completed. Please start again from Chintu.',
      );
      return;
    }
    try {
      const state = verifySignupState(parsed.data.state, jwtSecret);
      const timezone = assertIanaTimezone(state.timezone);
      const owned = await ownedBusinessId(state.userId);
      if (!owned || owned !== state.businessId) {
        sendCallbackPage(res, 403, 'This WhatsApp connection request does not belong to an active business.');
        return;
      }
      await meta.connect({
        businessId: state.businessId,
        userId: state.userId,
        code: parsed.data.code,
        timezone,
        wabaId: parsed.data.wabaId,
        phoneNumberId: parsed.data.phoneNumberId,
      });
      sendCallbackPage(res, 200, 'WhatsApp connected successfully. You can close this window.');
    } catch (error) {
      const status = error instanceof WhatsAppOnboardingConflictError ? error.statusCode : 400;
      sendCallbackPage(res, status, 'WhatsApp connection could not be completed. Please try again.');
    }
  });

  router.get('/meta/status', auth, async (req, res) => {
    const ctx = await scope(req, res);
    if (!ctx) return;
    try {
      res.json({ account: await meta.status(ctx.businessId) });
    } catch (error) {
      sendSafeError(res, error);
    }
  });

  router.post('/meta/disconnect', auth, async (req, res) => {
    const ctx = await scope(req, res);
    if (!ctx) return;
    try {
      res.json(await meta.disconnect(ctx.businessId));
    } catch (error) {
      sendSafeError(res, error);
    }
  });

  return router;
}

/**
 * Meta webhook (verify handshake + inbound messages/statuses), mounted at
 * /api/messages/whatsapp/webhook BEFORE express.json(): the HMAC covers the raw body.
 * From ../d10/backend/routes/whatsapp.ts; events go straight to MessagesService.
 */
export interface WhatsAppFlowReply {
  businessId: string;
  signedMeta?: true;
  wabaId?: string;
  phoneNumberId: string;
  callerNumber: string;
  providerMessageId: string;
  inReplyToProviderMessageId?: string;
  receivedAt: Date;
  responseJson: string;
}

export function createWhatsAppWebhookRouter(
  providers: WhatsAppProviders,
  sink: WhatsAppInboundSink,
  onFlowReply?: (reply: WhatsAppFlowReply) => Promise<boolean | 'retry'>,
): Router {
  const router = Router();
  const { config, meta } = providers;

  router.get('/', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (config.webhookVerifyToken && mode === 'subscribe' && token === config.webhookVerifyToken) {
      res
        .status(200)
        .type('text/plain')
        .send(String(challenge ?? ''));
    } else {
      console.warn('[whatsapp-webhook] verification failed — token mismatch');
      res.status(403).json({ error: 'Forbidden' });
    }
  });

  router.post(
    '/',
    express.raw({ type: 'application/json', limit: '5mb' }),
    async (req: Request, res: Response) => {
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
      const signatureHeader = req.headers['x-hub-signature-256'];
      const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
      if (!verifySignature(rawBody, signature, config.appSecret || undefined)) {
        console.warn('[whatsapp-webhook] invalid signature, rejecting');
        res.status(401).json({ error: 'Invalid signature' });
        return;
      }

      let body: JsonObject;
      try {
        const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError();
        body = parsed as JsonObject;
      } catch {
        res.status(400).json({ error: 'Invalid JSON payload' });
        return;
      }

      try {
        const { events } = normalizeWhatsAppWebhook(body);
        let handled = 0;
        for (const event of events) {
          const businessId = await meta.businessForPhoneNumberId(event.route.phoneNumberId);
          if (!businessId) continue;
          if (event.kind === 'inbound_message') {
            const flowResult = event.flowResponseJson
              ? await onFlowReply?.({
                  businessId,
                  ...(config.appSecret && signature ? { signedMeta: true } : {}),
                  wabaId: event.route.wabaId,
                  phoneNumberId: event.route.phoneNumberId,
                  callerNumber: `+${event.senderWaId}`,
                  providerMessageId: event.providerMessageId,
                  inReplyToProviderMessageId: event.contextMessageId,
                  receivedAt: event.occurredAt,
                  responseJson: event.flowResponseJson,
                })
              : false;
            if (flowResult === 'retry') {
              res.status(503).json({ code: 'FLOW_REPLY_RETRY' });
              return;
            }
            if (flowResult) {
              handled += 1;
              continue;
            }
            await sink.recordInbound({
              businessId,
              channel: 'WHATSAPP',
              contactPhone: `+${event.senderWaId}`,
              contactName: event.contact?.profileName ?? null,
              body: event.text ?? `[${event.messageType}]`,
              providerMessageId: event.providerMessageId,
              receivedAt: event.occurredAt,
            });
          } else {
            const status =
              event.status === 'failed'
                ? 'FAILED'
                : event.status === 'read'
                  ? 'READ'
                  : event.status === 'delivered'
                    ? 'DELIVERED'
                    : event.status === 'sent'
                      ? 'SENT'
                      : null;
            if (!status) continue;
            await sink.updateStatusByProviderId(
              event.providerMessageId,
              status,
              event.errorCodes.length ? `Meta error ${event.errorCodes.join(', ')}` : undefined,
            );
          }
          handled += 1;
        }
        res.status(200).json({ status: 'ok', events: events.length, handled });
      } catch (error) {
        // Do not acknowledge an unpersisted delivery: Meta retries, and recordInbound is idempotent.
        console.error('[whatsapp-webhook] ingestion failed:', error);
        res.status(503).json({ error: 'Webhook ingestion temporarily unavailable' });
      }
    },
  );

  return router;
}

function normalizeVersion(value: string): string {
  return value.startsWith('v') ? value : `v${value}`;
}

function requiredEnv(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

function sendCallbackPage(res: Response, status: number, message: string): void {
  const eventType = status >= 200 && status < 300 ? 'd10:whatsapp-connected' : 'd10:whatsapp-error';
  res.status(status).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>WhatsApp connection</title></head><body><main><h1>Chintu</h1><p>${message}</p><button type="button" onclick="window.close()">Close window</button></main>
<script>if(window.opener){window.opener.postMessage({type:${JSON.stringify(eventType)}},'*')}</script></body></html>`);
}

function sendSafeError(res: Response, error: unknown): void {
  if (error instanceof WhatsAppOnboardingConflictError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  if (error instanceof MetaOnboardingError) {
    res.status(502).json({
      error: error.message,
      stage: error.stage,
      providerCode: error.providerCode,
      providerSubcode: error.providerSubcode,
    });
    return;
  }
  if (error instanceof Error && /is not configured$/.test(error.message)) {
    res.status(503).json({ error: error.message });
    return;
  }
  if (
    error instanceof Error &&
    (error.message.includes('timezone') ||
      error.message.includes('signup state') ||
      error.message.includes('Signup state'))
  ) {
    res.status(400).json({ error: error.message });
    return;
  }
  // Deliberately omit the source error: OAuth responses and HTTP configs can contain credentials.
  res.status(500).json({ error: 'WhatsApp onboarding failed' });
}
