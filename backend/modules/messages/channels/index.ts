export type { ChannelAdapter, ChannelAdapterMap, ChannelSendResult, OutboundChannelMessage } from './types';
export { LogChannelAdapter } from './log';
export {
  WhatsAppChannelAdapter,
  createWhatsAppProviders,
  whatsAppMetaConfigFromEnv,
  type WhatsAppProviders,
  type WhatsAppMetaConfig,
} from './whatsapp';
export { WhatsAppWebService, type WhatsAppWebStatus } from './whatsapp-web';
export type { WhatsAppInboundSink } from './whatsapp-sink';
