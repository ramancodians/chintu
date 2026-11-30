import type { PrismaClient } from '../../lib/prisma';
import type {
  Conversation,
  ConversationChannel,
  Message,
  MessageAuthor,
  MessageStatus,
} from '../../generated/prisma/client';
import { D10WhatsAppSendUnconfirmed } from './channels/d10-whatsapp';
import { LogChannelAdapter } from './channels/log';
import type { ChannelAdapter, ChannelAdapterMap } from './channels/types';

export interface InboundEvent {
  conversation: Conversation;
  message: Message;
}

/**
 * Called after an inbound message is persisted. The `ai` module can register
 * one to auto-reply (via `service.sendOutbound(..., { author: 'AI' })`).
 * Errors are caught and logged so a failing hook never loses the inbound row.
 */
export type OnInboundHook = (event: InboundEvent, service: MessagesService) => void | Promise<void>;

export interface MessagesServiceOptions {
  /** Adapter per channel. */
  adapters?: ChannelAdapterMap;
  /** Used for channels missing from `adapters`. Defaults to LogChannelAdapter. */
  defaultAdapter?: ChannelAdapter;
  onInbound?: OnInboundHook;
  /**
   * Guardrail Agent hook for automated (AI / SYSTEM) WhatsApp and SMS sends. Returns a refusal message to stop the
   * send, or null. Staff typing in the inbox are not gated here; MCP sends are gated in the MCP executor.
   */
  guardOutbound?: (input: {
    businessId: string;
    to: string;
    body: string;
    author: string;
    onBehalfOf?: SendOutboundOptions['onBehalfOf'];
  }) => Promise<string | null>;
}

/** The Guardrail Agent refused an automated send. */
export class MessageBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageBlockedError';
  }
}

export interface ListConversationsOptions {
  channel?: ConversationChannel;
  limit?: number;
  /** Conversation id to continue after (from the previous page's `nextCursor`). */
  cursor?: string;
}

export interface GetMessagesOptions {
  limit?: number;
  /** Message id: return messages older than this one (from the previous page's `nextCursor`). */
  before?: string;
}

export interface SendOutboundOptions {
  author?: Extract<MessageAuthor, 'STAFF' | 'AI' | 'SYSTEM'>;
  authorUserId?: string | null;
  /**
   * Platform sends on behalf of another business (e.g. the Data Gatherer messaging an onboarded owner from Chintu's
   * WhatsApp): the Guardrail checks the recipient against `businessId` instead of the sending business.
   */
  onBehalfOf?: { businessId: string; agentId: string };
}

export interface RecordInboundInput {
  businessId: string;
  channel: ConversationChannel;
  contactPhone: string;
  contactName?: string | null;
  body: string;
  providerMessageId?: string | null;
  receivedAt?: Date;
}

export class MessageNotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'MessageNotFoundError';
  }
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

export class MessagesService {
  private readonly adapters: ChannelAdapterMap;
  private readonly defaultAdapter: ChannelAdapter;
  private onInbound?: OnInboundHook;

  constructor(
    private readonly prisma: PrismaClient,
    options: MessagesServiceOptions = {},
  ) {
    this.adapters = options.adapters ?? {};
    this.defaultAdapter = options.defaultAdapter ?? new LogChannelAdapter();
    this.onInbound = options.onInbound;
    this.guardOutbound = options.guardOutbound;
  }

  private readonly guardOutbound: MessagesServiceOptions['guardOutbound'];

  /** Register (or replace) the inbound hook after construction. */
  setOnInbound(hook: OnInboundHook | undefined): void {
    this.onInbound = hook;
  }

  adapterFor(channel: ConversationChannel): ChannelAdapter {
    return this.adapters[channel] ?? this.defaultAdapter;
  }

  /** Conversations for a business, most recent activity first, each with its latest message. */
  async listConversations(businessId: string, options: ListConversationsOptions = {}) {
    const limit = clampLimit(options.limit);
    const rows = await this.prisma.conversation.findMany({
      where: { businessId, ...(options.channel ? { channel: options.channel } : {}) },
      orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      include: { messages: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    const page = rows.slice(0, limit);
    return {
      conversations: page.map(({ messages, ...conversation }) => ({
        ...conversation,
        lastMessage: messages[0] ?? null,
      })),
      nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  /** One business-scoped conversation plus a page of messages in chronological order. */
  async getConversation(businessId: string, conversationId: string, options: GetMessagesOptions = {}) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, businessId },
    });
    if (!conversation) return null;

    const limit = clampLimit(options.limit);
    const rows = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(options.before ? { cursor: { id: options.before }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      conversation,
      messages: page.reverse(),
      nextCursor: rows.length > limit ? (page[0]?.id ?? null) : null,
    };
  }

  /** Persist QUEUED, hand to the channel adapter, then mark SENT or FAILED. */
  async sendOutbound(
    businessId: string,
    conversationId: string,
    body: string,
    options: SendOutboundOptions = {},
  ): Promise<Message> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, businessId },
    });
    if (!conversation) throw new MessageNotFoundError('Conversation');
    const author = options.author ?? 'STAFF';
    if (
      this.guardOutbound &&
      author !== 'STAFF' &&
      (conversation.channel === 'WHATSAPP' || conversation.channel === 'SMS')
    ) {
      const refusal = await this.guardOutbound({
        businessId,
        to: conversation.contactPhone,
        body,
        author,
        onBehalfOf: options.onBehalfOf,
      });
      if (refusal) throw new MessageBlockedError(refusal);
    }

    const now = new Date();
    const [queued] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          conversationId,
          direction: 'OUTBOUND',
          author: options.author ?? 'STAFF',
          authorUserId: options.authorUserId ?? null,
          body,
          status: 'QUEUED',
        },
      }),
      this.prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: now, status: 'OPEN', closedAt: null },
      }),
    ]);

    try {
      const { providerMessageId } = await this.adapterFor(conversation.channel).send({
        messageId: queued.id,
        conversationId,
        businessId,
        channel: conversation.channel,
        to: conversation.contactPhone,
        body,
      });
      return await this.prisma.message.update({
        where: { id: queued.id },
        data: { status: 'SENT', providerMessageId, sentAt: new Date() },
      });
    } catch (error) {
      if (error instanceof D10WhatsAppSendUnconfirmed) {
        return this.prisma.message.update({
          where: { id: queued.id },
          data: {
            failureMessage: error.message,
            metadata: { delivery: 'uncertain', provider: 'd10' },
          },
        });
      }
      return this.prisma.message.update({
        where: { id: queued.id },
        data: {
          status: 'FAILED',
          failedAt: new Date(),
          failureMessage: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /** Find-or-create the conversation, then send the first outbound message. */
  async startConversation(
    input: {
      businessId: string;
      channel: ConversationChannel;
      contactPhone: string;
      contactName?: string | null;
      customerId?: string | null;
      body: string;
    },
    options: SendOutboundOptions = {},
  ) {
    const conversation = await this.findOrCreateConversation(input);
    const message = await this.sendOutbound(input.businessId, conversation.id, input.body, options);
    return { conversation, message };
  }

  /**
   * Record a message from a contact. Idempotent on providerMessageId: a
   * redelivered provider event returns the existing row and skips the hook.
   */
  async recordInbound(input: RecordInboundInput): Promise<InboundEvent & { duplicate: boolean }> {
    if (input.providerMessageId) {
      const existing = await this.prisma.message.findUnique({
        where: { providerMessageId: input.providerMessageId },
        include: { conversation: true },
      });
      if (existing) {
        const { conversation, ...message } = existing;
        return { conversation, message, duplicate: true };
      }
    }

    const found = await this.findOrCreateConversation(input);
    const receivedAt = input.receivedAt ?? new Date();
    const [message, conversation] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          conversationId: found.id,
          direction: 'INBOUND',
          author: 'CONTACT',
          body: input.body,
          status: 'RECEIVED',
          providerMessageId: input.providerMessageId ?? null,
          createdAt: receivedAt,
        },
      }),
      this.prisma.conversation.update({
        where: { id: found.id },
        data: {
          lastMessageAt: receivedAt,
          status: 'OPEN',
          closedAt: null,
          ...(input.contactName && !found.contactName ? { contactName: input.contactName } : {}),
        },
      }),
    ]);

    const event = { conversation, message };
    if (this.onInbound) {
      try {
        await this.onInbound(event, this);
      } catch (error) {
        console.error('[messages] onInbound hook failed', error);
      }
    }
    return { ...event, duplicate: false };
  }

  /** For provider status callbacks (DELIVERED / READ / FAILED). Returns null if unknown. */
  async updateStatusByProviderId(
    providerMessageId: string,
    status: Extract<MessageStatus, 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'>,
    failureMessage?: string,
  ): Promise<Message | null> {
    const at = new Date();
    const stamp =
      status === 'DELIVERED'
        ? { deliveredAt: at }
        : status === 'READ'
          ? { readAt: at }
          : status === 'FAILED'
            ? { failedAt: at, failureMessage: failureMessage ?? null }
            : { sentAt: at };
    const result = await this.prisma.message.updateMany({
      where: { providerMessageId },
      data: { status, ...stamp },
    });
    if (result.count === 0) return null;
    return this.prisma.message.findUnique({ where: { providerMessageId } });
  }

  private async findOrCreateConversation(input: {
    businessId: string;
    channel: ConversationChannel;
    contactPhone: string;
    contactName?: string | null;
    customerId?: string | null;
  }): Promise<Conversation> {
    return this.prisma.conversation.upsert({
      where: {
        businessId_channel_contactPhone: {
          businessId: input.businessId,
          channel: input.channel,
          contactPhone: input.contactPhone,
        },
      },
      update: {},
      create: {
        businessId: input.businessId,
        channel: input.channel,
        contactPhone: input.contactPhone,
        contactName: input.contactName ?? null,
        customerId: input.customerId ?? null,
      },
    });
  }
}
