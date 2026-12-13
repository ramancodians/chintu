import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import compression from 'compression';
import cors from 'cors';
import path from 'path';
import { setDefaultResultOrder } from 'node:dns';
import { createPrismaClient } from './lib/prisma';
import { isE164 } from './lib/phone';
import { getAppEnv } from './config/app-env';
import { chintuLanguage } from '../shared/locales';
import { chintuWhatsAppLocaleRoutes } from './config/chintu-whatsapp-locales';
import { contentSecurityPolicyDirectives } from './config/security-headers';
import { cloudflareSafeStatus } from './middleware/cloudflare-safe-status';
import { createHealthRouter } from './routes/health';
import { createLocalAdminRouter, localAdminToken } from './routes/local-admin';
import { createAuthRouter } from './routes/auth';
import { androidAppLinks } from './routes/android-app-links';
import { createDevAgentsRouter } from './routes/dev-agents';
import { createAiEngine, createAiRouter, registerDefaultTools } from './modules/ai';
import { createLocalAdminBusinessMutations } from './modules/admin/business-deletion';
import { createLocalAdminUserMutations } from './modules/admin/mutations';
import { createAuditLog } from './modules/audit';
import { createAiCreditMcp } from './modules/ai-credits/mcp-tools';
import { createAiCreditPricePolicy } from './modules/ai-credits/pricing';
import { createAiCreditRouter } from './modules/ai-credits/router';
import { AiCreditService } from './modules/ai-credits/service';
import { hasNoEnabledHermesToolsets } from './modules/business-agents/hermes-client';
import { createOwnerAgentRouter } from './modules/business-agents/owner-router';
import { createBusinessReceptionFollowUpMcp } from './modules/business-agents/post-call-follow-up';
import {
  createBusinessReceptionPostCallMedia,
  readBusinessReceptionArtifact,
} from './modules/business-agents/post-call-media';
import {
  createBusinessReceptionPostCallMcp,
  createBusinessReceptionPostCallRouter,
} from './modules/business-agents/post-call-router';
import { startBusinessReceptionPostCallWorker } from './modules/business-agents/post-call-worker';
import { createBusinessReceptionBookingRouter } from './modules/business-agents/reception-booking-router';
import { startBusinessAgentPilotWorker } from './modules/business-agents/pilot-runtime-worker';
import { createBusinessReceptionDialogue } from './modules/business-agents/reception-dialogue';
import { createBusinessReceptionFormRouter } from './modules/business-agents/reception-form-router';
import { createBusinessReceptionWhatsApp } from './modules/business-agents/reception-form-whatsapp';
import { createBusinessReceptionFormWhatsAppProvider } from './modules/business-agents/reception-form-whatsapp-provider';
import { businessHermesRuntimeDirectory } from './modules/business-agents/runtime-directory';
import {
  activateBusinessAgentUse,
  admitBusinessAgentUse,
  releaseBusinessAgentUse,
} from './modules/business-agents/runtime-demand';
import {
  createChintuDetailsReplyHandler,
  createChintuWhatsAppHandoff,
  createD10WhatsAppFlowReplyRouter,
  createMessagesRouter,
  createWhatsAppProviders,
  createWhatsAppRouter,
  createWhatsAppWebhookRouter,
  MessagesService,
} from './modules/messages';
import {
  createCallingRouter,
  createCallingService,
  createPlivoCallRouter,
  createCallingWebhookRouter,
  createIvrRouter,
  createPhoneNumberRouter,
  createCallingSetupRouter,
} from './modules/calling';
import {
  createAudioMakerRouter,
  createAudioPublicRouter,
  liveIvrForCall,
  makeClip,
  synthesizeReceptionSpeech,
} from './modules/audio-maker';
import { createImageMakerRouter, createImagePublicRouter } from './modules/image-maker';
import { resolveMcpConfig } from './modules/mcp/config';
import { createReceptionLive, receptionReplyXml } from './modules/calling/reception-live';
import { getPreferredCallerLanguage } from './modules/calling/caller-language';
import {
  createReceptionRecording,
  createReceptionRecordingRouter,
  RECEPTION_RECORDING_ROUTE,
} from './modules/calling/reception-recording';
import { createTlsAskRouter, createWebsiteAdminRouter, createWebsitePublicRouter } from './modules/website';
import {
  createFeaturesRouter,
  createPaymentsRouter,
  createPaymentsWebhookRouter,
  FeatureBillingService,
  PaymentsService,
} from './modules/payments';
import { createBusinessRouter, resolveBusinessTimezone } from './modules/business';
import { createMembersRouter } from './modules/members';
import { createBusinessProfilerRouter, getBusinessProfiler } from './modules/business-profiler';
import { configureKnowledgeBase, createKnowledgeBaseRouter } from './modules/knowledge-base';
import { createCallingReadBridge } from './modules/mcp-call-bridge';
import {
  createCommunicationsMcp,
  guardDirectMessageContribution,
  startCommunicationsWorkers,
  type CommunicationsOptions,
} from './modules/mcp-communications';
import { ownerMcp, startOwnerMarketingWorker } from './modules/mcp-owner';
import {
  createGooglePresenceRouter,
  createWebsiteInquiryRouter,
  getBusinessReviewLink,
  presenceMcp,
} from './modules/mcp-presence';
import { salesMcp } from './modules/mcp-sales';
import { mountMcp } from './modules/mcp';
import * as businessMcp from './modules/business/mcp-tools';
import * as messagesMcp from './modules/messages/mcp-tools';
import * as callingMcp from './modules/calling/mcp-tools';
import { createReceptionTranscriptionMcp } from './modules/calling/reception-transcription-mcp';
import * as paymentsMcp from './modules/payments/mcp-tools';
import * as websiteMcp from './modules/website/mcp-tools';
import * as membersMcp from './modules/members/mcp-tools';
import * as aiMcp from './modules/ai/mcp-tools';
import * as businessProfilerMcp from './modules/business-profiler/mcp-tools';
import * as knowledgeBaseMcp from './modules/knowledge-base/mcp-tools';
import * as audioMakerMcp from './modules/audio-maker/mcp-tools';
import * as imageMakerMcp from './modules/image-maker/mcp-tools';
import * as organiserMcp from './modules/organiser/mcp-tools';
import { createOrganiserRouter, organiserAssistantTools, startOrganiser } from './modules/organiser';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const databaseUrl = requiredEnv('DATABASE_URL');
  const jwtSecret = requiredEnv('JWT_SECRET');
  const port = Number(process.env.PORT || 3000);

  const databaseEndpoint = new URL(databaseUrl);
  console.log(`[database] connecting to ${databaseEndpoint.hostname}:${databaseEndpoint.port || '5432'}`);
  setDefaultResultOrder('ipv4first');

  const prisma = createPrismaClient(databaseUrl);
  await prisma.$connect();
  await prisma.$queryRaw`SELECT 1`;
  const audit = createAuditLog(prisma);
  console.log('[database] connection ready');

  const app = express();
  app.locals.userSessionExists = async (userId: string) =>
    Boolean(await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }));
  const isProduction = process.env.NODE_ENV === 'production';
  const appUrl = process.env.APP_URL;
  const corsOrigin = isProduction && appUrl ? appUrl : true;
  // Production sits behind exactly one reverse proxy (Caddy), so trust one hop for req.ip / rate limiting.
  if (isProduction) app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: contentSecurityPolicyDirectives({ isProduction, appUrl }),
      },
      crossOriginEmbedderPolicy: false,
      // Razorpay netbanking / 3-D Secure run in a popup that reports back through window.opener; `same-origin`
      // severs it and the payment fails with "could not be completed".
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: false,
    }),
  );
  app.use(
    cors({
      origin: corsOrigin,
      exposedHeaders: ['Content-Disposition'],
      credentials: !isProduction || Boolean(appUrl),
    }),
  );
  // MCP responses must not be buffered by compression (matches D10).
  app.use(compression({ filter: (req, res) => req.path !== '/mcp' && compression.filter(req, res) }));
  app.use(cloudflareSafeStatus);

  const limiter = (max: number) =>
    rateLimit({
      windowMs: 15 * 60 * 1_000,
      max,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many attempts. Please try again later.' },
    });
  // One instance is one budget, keyed by IP: every router sharing it draws down the same counter.
  const generalLimiter = limiter(1_000);
  // Deliberately low: guards sign-in against guessing.
  const authLimiter = limiter(20);

  // Razorpay signs the raw body, so its webhook must be mounted before the JSON parser.
  const payments = new PaymentsService(prisma);
  const featureBilling = new FeatureBillingService(prisma);
  app.use('/api/payments/webhooks/razorpay', createPaymentsWebhookRouter(prisma, payments, featureBilling));
  // WhatsApp: Meta Cloud API (Embedded Signup) + WhatsApp Web (Baileys QR) behind the WHATSAPP channel.
  // Meta signs the raw body, so its webhook is also mounted before the JSON parser.
  const whatsApp = createWhatsAppProviders(prisma);
  const businessFormWhatsApp = createBusinessReceptionWhatsApp(prisma, {
    applicationSecret: jwtSecret,
    enabled: isProduction && getAppEnv() === 'production' && Boolean(whatsApp.config.appSecret),
    provider: createBusinessReceptionFormWhatsAppProvider(prisma, {
      meta: whatsApp.meta,
      graphApiVersion: whatsApp.config.graphApiVersion,
    }),
  });
  const handoffConfig = {
    businessId: process.env.CHINTU_WHATSAPP_BUSINESS_ID?.trim() ?? '',
    phoneNumberId: whatsApp.d10?.phoneNumberId ?? process.env.CHINTU_WHATSAPP_PHONE_NUMBER_ID?.trim() ?? '',
    flowId: process.env.CHINTU_WHATSAPP_FLOW_ID?.trim() ?? '',
    templateName: process.env.CHINTU_WHATSAPP_TEMPLATE_NAME?.trim() ?? '',
    templateLanguage: process.env.CHINTU_WHATSAPP_TEMPLATE_LANGUAGE?.trim() || 'en_US',
    graphApiVersion: whatsApp.config.graphApiVersion,
  };
  let chintuWhatsApp: ReturnType<typeof createChintuWhatsAppHandoff> | undefined;
  if (isProduction && getAppEnv() === 'production' && Object.values(handoffConfig).every(Boolean)) {
    try {
      chintuWhatsApp = createChintuWhatsAppHandoff(prisma, whatsApp.meta, {
        ...handoffConfig,
        d10: whatsApp.d10,
        localeRoutes: chintuWhatsAppLocaleRoutes,
      });
    } catch {
      console.warn('[chintu:whatsapp] invalid_handoff_configuration');
    }
  }
  const messages = new MessagesService(prisma, { adapters: { WHATSAPP: whatsApp.adapter } });
  whatsApp.web.setSink(messages);
  const messageSendTool = messagesMcp.mcpTools.find((tool) => tool.name === 'prepare_message_send');
  const messageSendOperation = messagesMcp.mcpOperations.find(
    (operation) => operation.action === 'MESSAGE_SEND',
  );
  if (!messageSendTool || !messageSendOperation) throw new Error('The MCP message tools are unavailable.');
  const callingReadBridge = createCallingReadBridge();
  const communicationsOptions: CommunicationsOptions = {
    whatsApp,
    messageSendTool,
    messageSendOperation,
    getBusinessReviewLink,
    graphApiVersion: whatsApp.config.graphApiVersion,
    getCallingReadiness: callingReadBridge?.getCallingReadiness,
    getCallSummary: callingReadBridge?.getCallSummary,
  };
  const onFlowReply =
    chintuWhatsApp && createChintuDetailsReplyHandler(prisma, chintuWhatsApp.findDetailsFormRequest);
  const d10WhatsAppKey = process.env.CHINTU_D10_WHATSAPP_KEY?.trim();
  if (d10WhatsAppKey && whatsApp.d10 && chintuWhatsApp && onFlowReply) {
    app.use(
      '/api/internal/d10/whatsapp/flow-reply',
      createD10WhatsAppFlowReplyRouter({
        key: d10WhatsAppKey,
        businessId: whatsApp.d10.businessId,
        businessExists: async () =>
          Boolean(await prisma.business.findUnique({ where: { id: handoffConfig.businessId }, select: { id: true } })),
        findRequest: chintuWhatsApp.findDetailsFormRequest,
        receive: onFlowReply,
      }),
    );
  }
  app.use('/api/messages/whatsapp/webhook', createWhatsAppWebhookRouter(whatsApp, messages, async (reply) =>
    (await businessFormWhatsApp.receive(reply)) || Boolean(await onFlowReply?.(reply)),
  ));
  app.use(express.json({ limit: '5mb' }));

  // Feature modules: one shared instance each so modules can call one another in-process.
  // Organiser (reminders / scheduled agent tasks) tools for the in-app Assistant; must precede createAiEngine.
  registerDefaultTools(...organiserAssistantTools);
  const ai = createAiEngine({ prisma });
  aiMcp.configureAiMcp({ engine: ai, prisma });
  const aiCredits = new AiCreditService(prisma);
  const creditPricing = createAiCreditPricePolicy();
  // Outbound calls: CALLING_PROVIDER=plivo dials over Plivo REST, presents the business's own number and plays a
  // Gemini TTS message (audio-maker) when the callee answers.
  const calling = createCallingService(prisma, {
    speech: async (businessId, text) =>
      (await makeClip(businessId, { text, label: 'Outbound call' })).clip.url,
    callerIdForBusiness: async (businessId) => {
      const number = await prisma.businessPhoneNumber.findUnique({ where: { businessId } });
      return number?.status === 'ACTIVE' ? number.phoneNumber : null;
    },
  });
  // The MCP call tools must use this same service (business caller ID + Gemini messages), not a bare fallback.
  callingMcp.configureCallingMcp({ service: calling });
  // Business profiler → knowledge base: a finished profile (re)writes the business's `Business Profile.md`.
  const profiler = getBusinessProfiler(prisma);
  const knowledgeBase = configureKnowledgeBase(prisma, profiler);
  const adminToken = localAdminToken(databaseEndpoint);
  if (adminToken) {
    app.use(
      '/api/local-admin',
      generalLimiter,
      createLocalAdminRouter(prisma, knowledgeBase, adminToken, callingReadBridge?.getCallSummary, {
        audit,
        mutations: {
          users: createLocalAdminUserMutations(prisma),
          businesses: createLocalAdminBusinessMutations(prisma, {
            protectedBusinessIds: [process.env.CHINTU_WHATSAPP_BUSINESS_ID?.trim() ?? ''],
          }),
          notes: true,
        },
      }),
    );
  }
  profiler.onDone(async ({ businessId }) => {
    if (businessId) await knowledgeBase.syncBusinessProfile(businessId);
  });

  app.get('/.well-known/assetlinks.json', androidAppLinks(process.env.CHINTU_ANDROID_CERT_SHA256));
  app.use('/api/health', createHealthRouter(prisma));
  // Caddy on-demand TLS approval; blocked publicly by the Caddyfile, reached over the docker network.
  app.use('/api/internal/tls-ask', createTlsAskRouter(prisma));
  app.use('/api/auth', createAuthRouter(prisma, jwtSecret, { authLimiter }));
  app.use('/api/ai', generalLimiter, createAiRouter(prisma, jwtSecret, ai));
  // Before /api/messages: that router requires a JWT on every path, and the Meta callback has none.
  app.use('/api/messages/whatsapp', generalLimiter, createWhatsAppRouter(prisma, jwtSecret, whatsApp));
  app.use('/api/messages', generalLimiter, createMessagesRouter(prisma, jwtSecret, messages));
  // Provider webhooks first: they authenticate with CALLING_WEBHOOK_SECRET, not a user JWT.
  app.use('/api/calls/webhooks', createCallingWebhookRouter(prisma, { service: calling }));
  // Before /api/calls: its /:id route would otherwise shadow /number.
  app.use('/api/calls/number', generalLimiter, createPhoneNumberRouter(prisma, jwtSecret));
  // Calling setup after checkout: carrier KYC documents + chosen number (owner only).
  app.use('/api/calls/setup', generalLimiter, createCallingSetupRouter(prisma, jwtSecret));
  // Signed Plivo IVR callbacks use audio-maker prompts for business numbers.
  const configuredReceptionNumber = process.env.CHINTU_RECEPTION_NUMBER?.trim();
  const receptionNumber =
    isProduction && getAppEnv() === 'production' && isE164(configuredReceptionNumber)
      ? configuredReceptionNumber
      : undefined;
  const publicBaseUrl = resolveMcpConfig().baseUrl;
  const businessPostCall = createBusinessReceptionPostCallMedia(prisma, { publicBaseUrl });
  const businessHermesRuntimeFile = process.env.CHINTU_HERMES_RUNTIME_FILE?.trim();
  const businessHermesRuntime = businessHermesRuntimeFile
    ? businessHermesRuntimeDirectory(businessHermesRuntimeFile)
    : undefined;
  const receptionRecording = receptionNumber ? createReceptionRecording({ publicBaseUrl }) : undefined;
  const receptionLive = receptionNumber || businessHermesRuntime
    ? createReceptionLive(publicBaseUrl, {
        env: receptionNumber ? process.env : { ...process.env, CHINTU_LIVE_PROVIDER: 'openrouter' },
        recording: receptionRecording,
        speak: synthesizeReceptionSpeech,
        queueDetailsForm: chintuWhatsApp?.queueDetailsForm,
        businessReception: businessHermesRuntime
          ? createBusinessReceptionDialogue(prisma, businessHermesRuntime.resolveCustomer, businessFormWhatsApp.handoff)
          : undefined,
        businessUse: businessHermesRuntime
          ? {
              activate: (use) => activateBusinessAgentUse(prisma, use),
              release: (use) => releaseBusinessAgentUse(prisma, use),
            }
          : undefined,
        businessPostCall: businessHermesRuntime ? businessPostCall.begin : undefined,
      })
    : undefined;
  const receptionReply = (callId: string, callerNumber: string, greetedByIvr?: boolean) =>
    receptionReplyXml({ live: receptionLive, callId, callerNumber, publicBaseUrl, greetedByIvr });
  if (receptionLive && receptionRecording) {
    app.use(
      RECEPTION_RECORDING_ROUTE,
      generalLimiter,
      createReceptionRecordingRouter(receptionRecording, receptionReply),
    );
  }
  if (receptionLive) {
    app.get('/api/calls/ivr/reception-greeting/:token', generalLimiter, (req, res) => {
      const audio = receptionLive.getOpeningAudio(String(req.params.token));
      if (!audio) {
        res.status(404).end();
        return;
      }
      res.set('Cache-Control', 'private, no-store').type('audio/wav').send(audio);
    });
  }
  app.use(
    '/api/calls/ivr',
    generalLimiter,
    createIvrRouter(prisma, {
      liveIvr: liveIvrForCall,
      businessReception: receptionLive?.businessMediaAvailable && businessHermesRuntime
        ? async (route, callId, callerNumber) => {
            const admission = await admitBusinessAgentUse(prisma, {
              businessId: route.businessId,
              ownerUserId: route.ownerUserId,
              generation: route.generation,
              requestKey: callId,
              kind: 'CALL',
            });
            if (admission.status !== 'reserved') return undefined;
            const runtime = await businessHermesRuntime.resolveCustomer(route);
            if (!runtime?.socketPath || !(await hasNoEnabledHermesToolsets(runtime))) return undefined;
            return receptionLive.businessStreamXml(route, callId, admission.use, callerNumber);
          }
        : undefined,
      publicBaseUrl,
      receptionNumber,
      receptionGreeting: receptionLive?.openingGreeting,
      receptionNotice: receptionLive && receptionRecording
        ? async (callId, greetedByIvr, callerNumber) => {
            const preferred = await getPreferredCallerLanguage(callerNumber).catch(() => null);
            return receptionRecording.noticeXml(callId, greetedByIvr, chintuLanguage(preferred));
          }
        : undefined,
      receptionReply,
    }),
  );
  // Plivo answer/hangup callbacks for outbound calls (signed by Plivo, no JWT): play the call's Gemini audio.
  app.use(
    '/api/calls/plivo',
    generalLimiter,
    createPlivoCallRouter(calling, { publicBaseUrl: resolveMcpConfig().baseUrl }),
  );
  app.use('/api/calls', generalLimiter, createCallingRouter(prisma, jwtSecret, { service: calling }));
  app.use('/api/payments', generalLimiter, createPaymentsRouter(prisma, jwtSecret, payments));
  // The business's own paid features (onboarding checkout → Razorpay → MCP tools unlocked).
  app.use('/api/billing', generalLimiter, createFeaturesRouter(prisma, jwtSecret, featureBilling));
  app.use(
    '/api/ai-credits',
    generalLimiter,
    createAiCreditRouter(prisma, jwtSecret, aiCredits, creditPricing),
  );
  app.use('/api/sites', generalLimiter, createWebsitePublicRouter(prisma));
  app.use('/api/website', generalLimiter, createWebsiteAdminRouter(prisma, jwtSecret));
  app.use('/api/website-engagement', generalLimiter, createWebsiteInquiryRouter(prisma));
  app.use('/api/presence/google', generalLimiter, createGooglePresenceRouter(prisma, jwtSecret));
  app.use(
    '/api/business/reception-forms',
    generalLimiter,
    createBusinessReceptionFormRouter(prisma, jwtSecret, businessFormWhatsApp),
  );
  app.use(
    '/api/business/reception-booking',
    generalLimiter,
    createBusinessReceptionBookingRouter(prisma, jwtSecret),
  );
  // Business profile, onboarding (industry template), hours, services, staff, customers and bookings.
  app.use(
    '/api/business/reception-calls',
    generalLimiter,
    createBusinessReceptionPostCallRouter(prisma, jwtSecret),
  );
  app.use(
    '/api/business',
    generalLimiter,
    createBusinessRouter(prisma, jwtSecret, {
      // Link the onboarding place's profile to the new business (starts it if needed), then write its vault.
      onOnboarded: async ({ userId, businessId, placeId }) => {
        if (placeId)
          await profiler
            .start({ placeId, userId, businessId })
            .catch((error) => console.warn('[knowledge-base] profiler link skipped', String(error)));
        await knowledgeBase.syncBusinessProfile(businessId);
      },
    }),
  );
  app.use('/api/members', generalLimiter, createMembersRouter(prisma, jwtSecret));
  // Public-data business profile from a Google Place ID (Places + website + listings, LLM-merged). Async jobs.
  app.use(
    '/api/business-profiler',
    generalLimiter,
    createBusinessProfilerRouter(prisma, jwtSecret, profiler),
  );
  // Per-business Obsidian-compatible vault (Markdown + Bases). Read-only API; notes are generated server-side.
  app.use('/api/knowledge-base', generalLimiter, createKnowledgeBaseRouter(jwtSecret, knowledgeBase));
  app.use('/api/organiser', generalLimiter, createOrganiserRouter(prisma, jwtSecret));
  // audio-maker (Gemini TTS call prompts + IVR) and image-maker (Nano Banana, on-brand). Public file routes serve
  // prompts to the telephony provider and images to pages; ids are unguessable.
  app.use('/api/audio', generalLimiter, createAudioPublicRouter(prisma));
  app.use('/api/audio-maker', generalLimiter, createAudioMakerRouter(prisma, jwtSecret));
  app.use('/api/images', generalLimiter, createImagePublicRouter(prisma));
  app.use('/api/image-maker', generalLimiter, createImageMakerRouter(prisma, jwtSecret));

  // MCP is the main surface ("Business MCP in 5 minutes"): remote MCP at /mcp (OAuth) + WebMCP session API,
  // sharing one tool registry. Every tool acts on the business bound to the principal.
  const mcpContributions = {
    business: businessMcp,
    messages: guardDirectMessageContribution(messagesMcp, communicationsOptions),
    calling: callingMcp,
    'reception-transcription': createReceptionTranscriptionMcp(),
    'business-reception-post-call': createBusinessReceptionPostCallMcp(),
    'business-reception-follow-up': createBusinessReceptionFollowUpMcp(),
    payments: paymentsMcp,
    website: websiteMcp,
    members: membersMcp,
    ai: aiMcp,
    'ai-credits': createAiCreditMcp(aiCredits, creditPricing),
    'business-profiler': businessProfilerMcp,
    'knowledge-base': knowledgeBaseMcp,
    'audio-maker': audioMakerMcp,
    'image-maker': imageMakerMcp,
    'mcp-sales': salesMcp,
    'mcp-communications': createCommunicationsMcp(communicationsOptions),
    'mcp-presence': presenceMcp,
    'mcp-owner': ownerMcp,
    organiser: organiserMcp,
  };
  const mcp = mountMcp(app, prisma, jwtSecret, {
    contributions: Object.values(mcpContributions),
    resolveTimezone: resolveBusinessTimezone,
  });
  if (businessHermesRuntime) {
    app.use('/api/business-agents', createOwnerAgentRouter(
      prisma,
      jwtSecret,
      mcp.executor,
      businessHermesRuntime.resolve,
    ));
  }
  // DEV ONLY: agent/tool/prompt catalog for the frontend /agents page.
  if (!isProduction) app.use('/api/dev', createDevAgentsRouter(mcpContributions));

  app.use('/api', generalLimiter, (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (isProduction) {
    const frontendDistPath = path.join(import.meta.dir, '../frontend/dist');
    app.get('/chintu-ai.vcf', (_req: Request, res: Response) => {
      res.set('Cache-Control', 'no-cache');
      res.type('text/vcard');
      res.download(path.join(frontendDistPath, 'chintu-ai.vcf'), 'chintu-ai.vcf');
    });
    app.use(
      express.static(frontendDistPath, {
        // index.html goes through the SPA fallback below with no-cache; only hashed assets are immutable.
        index: false,
        setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'),
      }),
    );
    app.get('/{*splat}', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(frontendDistPath, 'index.html'));
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    console.error('[server] request failed', error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
  });

  const listenHost = adminToken ? '127.0.0.1' : '0.0.0.0';
  const server = app.listen(port, listenHost, () => {
    console.log(
      `[server] listening on ${listenHost}:${port} cors=${JSON.stringify(corsOrigin)} database=postgresql`,
    );
  });
  receptionLive?.attach(server);
  const stopBusinessAgentPilot =
    receptionLive?.businessMediaAvailable && businessHermesRuntime
      ? startBusinessAgentPilotWorker(prisma, businessHermesRuntime)
      : undefined;

  // Reconnect linked WhatsApp Web devices from their encrypted credentials.
  void whatsApp.web.restore().catch((error) => console.error('[whatsapp-web] session restore failed', error));
  const stopCommunicationsWorkers = startCommunicationsWorkers(prisma, communicationsOptions);
  const stopMarketingWorker = startOwnerMarketingWorker(prisma);
  const stopCallingReadBridge = callingReadBridge?.start(prisma);
  chintuWhatsApp?.start();
  const stopBusinessFormWhatsApp = businessFormWhatsApp.start();
  const postCallApiKey = process.env.OPENROUTER_API_KEY?.trim();
  const stopBusinessPostCall =
    isProduction && getAppEnv() === 'production' && postCallApiKey
      ? startBusinessReceptionPostCallWorker(prisma, {
          apiKey: postCallApiKey,
          readRecording: readBusinessReceptionArtifact,
        })
      : undefined;
  // Organiser scheduler (BullMQ on REDIS_URL). Fired runs are delivered as INTERNAL messages to the job's creator.
  const stopOrganiser = await startOrganiser({
    prisma,
    engine: ai,
    deliver: async ({ businessId, userId, jobName, text }) => {
      await messages.startConversation(
        {
          businessId,
          channel: 'INTERNAL',
          contactPhone: `organiser:${userId}`,
          contactName: 'Organiser',
          body: `Organiser: ${jobName}\n\n${text}`,
        },
        { author: 'AI' },
      );
    },
  });

  const shutdown = async () => {
    await Promise.all([
      stopCommunicationsWorkers(),
      stopMarketingWorker(),
      stopCallingReadBridge?.(),
      receptionLive?.close(),
      stopBusinessAgentPilot?.(),
      chintuWhatsApp?.close(),
      stopBusinessFormWhatsApp(),
      stopBusinessPostCall?.(),
      stopOrganiser(),
    ]);
    await whatsApp.web.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await audit.flush();
    await prisma.$disconnect();
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void shutdown().finally(() => process.exit(0)));
  }
}

main().catch((error) => {
  console.error('[startup] failed', error);
  process.exit(1);
});
