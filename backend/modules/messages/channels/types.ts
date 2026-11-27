import type { ConversationChannel } from '../../../generated/prisma/client';

/** What an adapter needs to deliver one outbound message. */
export interface OutboundChannelMessage {
  messageId: string;
  conversationId: string;
  businessId: string;
  channel: ConversationChannel;
  /** Recipient address on the channel (E.164 for WHATSAPP/SMS). */
  to: string;
  body: string;
}

export interface ChannelSendResult {
  /** The provider's id for the message; stored in Message.providerMessageId. */
  providerMessageId: string;
}

/**
 * A transport. `send` resolves once the provider has accepted the message and
 * throws on failure (the service then marks the message FAILED).
 */
export interface ChannelAdapter {
  readonly name: string;
  send(message: OutboundChannelMessage): Promise<ChannelSendResult>;
}

/** Adapter per channel; channels without an entry fall back to the default adapter. */
export type ChannelAdapterMap = Partial<Record<ConversationChannel, ChannelAdapter>>;
