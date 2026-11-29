import type { PrismaClient } from '../../../lib/prisma';
import { createD10WhatsAppSender, D10WhatsAppSendUnconfirmed, type D10WhatsAppSender } from './d10-whatsapp';
import type { ChannelAdapter, ChannelSendResult, OutboundChannelMessage } from './types';
import { whatsAppEncryptionKey } from './whatsapp-crypto';
import { MetaWhatsAppClient } from './whatsapp-meta';
import { createWhatsAppOnboardingService, type WhatsAppOnboardingService } from './whatsapp-meta-accounts';
import { DirectMetaOnboardingClient, type MetaOnboardingClient } from './whatsapp-meta-onboarding';
import { WhatsAppWebService, webProviderMessageId } from './whatsapp-web';

/** Meta app settings, read once from the environment (names follow D10's onboarding README). */
export interface WhatsAppMetaConfig {
  appId: string;
  appSecret: string;
  configId: string;
  redirectUri: string;
  graphApiVersion: string;
  registrationPin: string;
  webhookVerifyToken: string;
  encryptionKey: string;
}

export function whatsAppMetaConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WhatsAppMetaConfig {
  return {
    appId: env.WHATSAPP_META_APP_ID || '',
    appSecret: env.WHATSAPP_META_APP_SECRET || '',
    configId: env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID || '',
    redirectUri: env.WHATSAPP_EMBEDDED_SIGNUP_REDIRECT_URI || '',
    graphApiVersion: env.WHATSAPP_GRAPH_API_VERSION || 'v25.0',
    registrationPin: env.WHATSAPP_REGISTRATION_PIN || '',
    webhookVerifyToken: env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '',
    encryptionKey: whatsAppEncryptionKey(),
  };
}

/**
 * The WHATSAPP channel. A business can connect a Meta WhatsApp Business number, a WhatsApp Web
 * linked device, or both. Replies go out on the provider the contact last wrote in on (so the
 * contact sees the same number); otherwise Meta (official) is preferred over WhatsApp Web.
 */
export class WhatsAppChannelAdapter implements ChannelAdapter {
  readonly name = 'whatsapp';

  constructor(
    private readonly prisma: PrismaClient,
    private readonly web: WhatsAppWebService,
    private readonly meta: WhatsAppOnboardingService,
    private readonly metaClient: () => MetaWhatsAppClient,
    private readonly d10?: D10WhatsAppSender,
  ) {}

  async send(message: OutboundChannelMessage): Promise<ChannelSendResult> {
    const webPrefix = webProviderMessageId(message.businessId, '');
    const lastInbound = await this.prisma.message.findFirst({
      where: {
        conversationId: message.conversationId,
        direction: 'INBOUND',
        providerMessageId: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { providerMessageId: true },
    });
    const viaWeb = lastInbound?.providerMessageId?.startsWith(webPrefix) ?? false;
    const webReady = this.web.isConnected(message.businessId);

    if (viaWeb && webReady) return this.sendWeb(message);
    const credentials = await this.meta.credentialsFor(message.businessId);
    if (credentials && !message.to.includes('@')) {
      const result = await this.metaClient().sendText({ ...credentials, to: message.to, body: message.body });
      return { providerMessageId: result.providerMessageId };
    }
    if (webReady) return this.sendWeb(message);
    if (this.d10?.businessId === message.businessId) {
      const result = await this.d10.send({
        kind: 'text',
        requestId: message.messageId,
        to: message.to,
        body: message.body,
      });
      if (result.status === 'accepted') return { providerMessageId: result.providerMessageId };
      if (result.status === 'unknown') throw new D10WhatsAppSendUnconfirmed();
      throw new Error(
        'The D10 WhatsApp sender could not send this message. A recent reply is required for text.',
      );
    }
    throw new Error('WhatsApp is not connected. Connect WhatsApp Business or WhatsApp Web first.');
  }

  private async sendWeb(message: OutboundChannelMessage): Promise<ChannelSendResult> {
    return { providerMessageId: await this.web.sendText(message.businessId, message.to, message.body) };
  }
}

export interface WhatsAppProviders {
  config: WhatsAppMetaConfig;
  web: WhatsAppWebService;
  meta: WhatsAppOnboardingService;
  d10?: D10WhatsAppSender;
  adapter: WhatsAppChannelAdapter;
}

/** Build both providers once (in backend/index.ts) and share them with the routers. */
export function createWhatsAppProviders(
  prisma: PrismaClient,
  config: WhatsAppMetaConfig = whatsAppMetaConfigFromEnv(),
): WhatsAppProviders {
  const web = new WhatsAppWebService(prisma, config.encryptionKey);
  // Keep Meta configuration lazy (as D10 does): a missing credential disables onboarding but
  // must not prevent the API (including webhooks and WhatsApp Web) from starting.
  let onboardingClient: MetaOnboardingClient | undefined;
  const getOnboardingClient = () =>
    (onboardingClient ??= new DirectMetaOnboardingClient({
      appId: config.appId,
      appSecret: config.appSecret,
      redirectUri: config.redirectUri,
      graphApiVersion: config.graphApiVersion,
      registrationPin: config.registrationPin,
    }));
  const meta = createWhatsAppOnboardingService({
    prisma,
    meta: {
      connect: (input) => getOnboardingClient().connect(input),
      subscribeAndRegister: (account) => getOnboardingClient().subscribeAndRegister(account),
    },
    tokenEncryptionKey: config.encryptionKey,
  });
  let client: MetaWhatsAppClient | undefined;
  const metaClient = () => (client ??= new MetaWhatsAppClient({ graphApiVersion: config.graphApiVersion }));
  const d10 = createD10WhatsAppSender();
  return { config, web, meta, d10, adapter: new WhatsAppChannelAdapter(prisma, web, meta, metaClient, d10) };
}
