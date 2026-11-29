import { z } from 'zod';
import { formatIndiaDateTime } from '../../../shared/india-time';
import type { Conversation, ConversationWork } from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import {
  McpDomainError,
  type McpDb,
  type McpModuleContribution,
  type McpToolDefinition,
} from '../mcp/contracts';
import {
  type CommunicationsOptions,
  getCallCapabilities,
  getWhatsAppCapabilities,
  id,
  instant,
  pageLimit,
  readTool,
  requireAssignableUser,
  stalePreview,
  untrustedContent,
  wrapMessagePreparation,
  wrappedMessage,
  writeOperation,
  writeTool,
} from './context';
import {
  directMessageWorkerEnabled,
  queueMessageDelivery,
  requireDeliveryRoute,
  resolveWhatsAppConversation,
} from './delivery';

const channel = z.enum(['WHATSAPP', 'SMS', 'WEB', 'INTERNAL']);
const workStatus = z.enum(['OPEN', 'WAITING', 'RESOLVED', 'HANDOFF']);
const workUpdate = z
  .object({
    conversation_id: id,
    status: workStatus,
    assigned_user_id: id.nullable(),
    follow_up_at: instant.nullable(),
  })
  .strict();
const workCommand = workUpdate.extend({
  version: z.number().int().nonnegative(),
  conversation_updated_at: instant,
  observed_inbound_at: instant.nullable(),
});
const bookingMessageArgs = z
  .object({
    booking_id: id,
    conversation_id: id.optional(),
    message_type: z.enum(['CONFIRMATION', 'REMINDER', 'RESCHEDULE', 'CANCELLATION']),
    idempotency_key: id,
  })
  .strict();
const bookingCommand = z
  .object({
    booking_id: id,
    conversation_id: id.nullable(),
    message_type: bookingMessageArgs.shape.message_type,
    booking_updated_at: instant,
    customer_phone: z.string(),
    route: z.string(),
    business_name: z.string(),
    business_address: z.string().nullable(),
    message: wrappedMessage,
  })
  .strict();

export function conversationWorkStatus(
  conversation: Pick<Conversation, 'status'>,
  work: Pick<ConversationWork, 'status' | 'basedOnMessageAt'> | null | undefined,
  latestInboundAt: Date | null | undefined,
) {
  if (work && (!latestInboundAt || (work.basedOnMessageAt && latestInboundAt <= work.basedOnMessageAt)))
    return work.status;
  return conversation.status === 'CLOSED' ? 'RESOLVED' : 'OPEN';
}

function workView(
  conversation: Pick<Conversation, 'status'>,
  work: ConversationWork | null | undefined,
  latestInboundAt: Date | null | undefined,
) {
  const status = conversationWorkStatus(conversation, work, latestInboundAt);
  return {
    status,
    assigned_user_id: work?.assignedUserId ?? null,
    follow_up_at: work?.status === status ? (work.followUpAt?.toISOString() ?? null) : null,
    version: work?.version ?? 0,
  };
}

async function getConversationWorkViews(
  db: McpDb,
  businessId: string,
  rows: readonly Pick<Conversation, 'id' | 'status'>[],
) {
  if (!rows.length) return new Map<string, ReturnType<typeof workView>>();
  const ids = rows.map((row) => row.id);
  const [work, latestInbound] = await Promise.all([
    db.conversationWork.findMany({ where: { businessId, conversationId: { in: ids } } }),
    db.message.groupBy({
      by: ['conversationId'],
      where: { conversationId: { in: ids }, conversation: { businessId }, direction: 'INBOUND' },
      _max: { createdAt: true },
    }),
  ]);
  const workById = new Map(work.map((row) => [row.conversationId, row]));
  const lastInboundById = new Map(latestInbound.map((row) => [row.conversationId, row._max.createdAt]));
  return new Map(
    rows.map((row) => [row.id, workView(row, workById.get(row.id), lastInboundById.get(row.id))]),
  );
}

const inboxRows = z.array(z.looseObject({ id, status: z.enum(['OPEN', 'CLOSED']) }));

/** Enrich the page selected by the base inbox tool without changing its filters or cursor. */
export function withInboxWork(tool: McpToolDefinition): McpToolDefinition {
  return {
    ...tool,
    description: `${tool.description} Each conversation also includes its work status, assignee and follow-up time.`,
    handler: async (ctx, args) => {
      const page = await tool.handler(ctx, args);
      const rows = inboxRows.parse(page.conversations);
      const work = await getConversationWorkViews(ctx.prisma, ctx.principal.businessId, rows);
      return {
        ...page,
        conversations: rows.map((row) => {
          const view = work.get(row.id)!;
          return {
            ...row,
            work_status: view.status,
            assigned_user_id: view.assigned_user_id,
            follow_up_at: view.follow_up_at,
          };
        }),
      };
    },
  };
}

async function getConversation(db: McpDb, businessId: string, conversationId: string) {
  const row = await db.conversation.findFirst({ where: { id: conversationId, businessId } });
  if (!row) throw new McpDomainError('NOT_FOUND', 'Conversation not found in this business.');
  return row;
}

async function getBookingMessageFacts(db: McpDb, businessId: string, bookingId: string) {
  const [booking, business] = await Promise.all([
    db.booking.findFirst({
      where: { id: bookingId, businessId },
      include: {
        customer: { select: { id: true, businessId: true, name: true, phone: true, status: true } },
      },
    }),
    db.business.findUnique({ where: { id: businessId }, select: { name: true, address: true } }),
  ]);
  if (!booking || !business || booking.customer.businessId !== businessId)
    throw new McpDomainError('NOT_FOUND', 'Booking not found in this business.');
  const phone = booking.customer.phone && normalizePhone(booking.customer.phone)?.e164;
  if (!phone || booking.customer.status !== 'ACTIVE')
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'The booking needs an active customer with a valid phone number.',
    );
  return { booking, business, phone };
}

async function getBookingDestination(
  db: McpDb,
  businessId: string,
  phone: string,
  customerId: string,
  conversationId?: string | null,
) {
  const [row, declined] = await Promise.all([
    resolveWhatsAppConversation(db, businessId, phone, conversationId, customerId),
    db.communicationPreference.findFirst({
      where: {
        businessId,
        channel: 'WHATSAPP',
        purpose: 'BOOKING',
        optedIn: false,
        OR: [{ customerId }, { destination: phone }],
      },
      select: { customerId: true },
    }),
  ]);
  if (declined)
    throw new McpDomainError('FORBIDDEN', 'The recipient has opted out of WhatsApp booking messages.');
  return row?.id ?? null;
}

function bookingMessageBody(
  facts: Awaited<ReturnType<typeof getBookingMessageFacts>>,
  type: z.output<typeof bookingMessageArgs>['message_type'],
) {
  const { booking, business } = facts;
  if (
    type === 'CANCELLATION'
      ? booking.status !== 'CANCELLED'
      : !['SCHEDULED', 'CONFIRMED'].includes(booking.status)
  )
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose a message that matches the current booking status.');
  if (type === 'CONFIRMATION' && booking.status !== 'CONFIRMED')
    throw new McpDomainError('INVALID_ARGUMENT', 'Mark the booking confirmed before sending confirmation.');
  if (type !== 'CANCELLATION' && booking.startsAt <= new Date())
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose an upcoming booking for this message type.');
  const when = formatIndiaDateTime(booking.startsAt, {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone: booking.businessTimezone,
  });
  const location = business.address ? ` at ${business.address}` : '';
  const update = {
    CONFIRMATION: `Your booking with ${business.name} on ${when}${location} is confirmed.`,
    REMINDER: `This is a reminder of your booking with ${business.name} on ${when}${location}.`,
    RESCHEDULE: `Your booking with ${business.name} is now on ${when}${location}.`,
    CANCELLATION: `Your booking with ${business.name} on ${when} has been cancelled.`,
  }[type];
  return `Hi ${booking.customer.name}, ${update} Please reply if you have any questions.`;
}

export function createInboxContribution(options: CommunicationsOptions): Required<McpModuleContribution> {
  const bookingScopes = ['biz:bookings:read', 'biz:customers:read'] as const;
  return {
    mcpTools: [
      readTool({
        name: 'get_channel_readiness',
        title: 'Check communication channels',
        description:
          'Read current WhatsApp, inbox and calling readiness for this business. A connected channel may still limit recipients or message types.',
        schema: z.object({}).strict(),
        handler: async ({ prisma, principal }) => {
          const [whatsapp, calling] = await Promise.all([
            getWhatsAppCapabilities(options, prisma, principal.businessId),
            getCallCapabilities(options, prisma, principal.businessId),
          ]);
          const d10 = options.whatsApp.d10;
          return {
            channels: {
              whatsapp_web: {
                state: whatsapp.webReady ? 'connected' : whatsapp.webStatus,
                can_read_inbox: true,
                can_send_text: whatsapp.webReady && directMessageWorkerEnabled(),
                can_publish_status: false,
                setup_path: '/whatsapp',
              },
              whatsapp_meta: {
                state: whatsapp.metaReady ? 'limited' : whatsapp.meta ? 'needs_reconnect' : 'disconnected',
                account_phone: whatsapp.meta?.displayPhoneNumber ?? null,
                can_read_inbox: true,
                can_send_text_in_service_window:
                  whatsapp.metaReady && directMessageWorkerEnabled() && Boolean(options.graphApiVersion),
                can_publish_status: false,
                setup_path: '/whatsapp',
              },
              ...(d10?.businessId === principal.businessId
                ? {
                    whatsapp_d10: {
                      state: 'limited',
                      account_phone: d10.sender,
                      can_send_text_in_service_window: directMessageWorkerEnabled(),
                      can_publish_status: false,
                    },
                  }
                : {}),
              sms: { state: 'simulated', can_read_inbox: true, can_send_text: false },
              web: { state: 'limited', can_read_inbox: true, can_send_text: false },
              calling: {
                state:
                  calling.inbound || calling.outbound
                    ? 'connected'
                    : calling.provider === 'mock'
                      ? 'simulated'
                      : 'unavailable',
                can_read_history: true,
                live_inbound: calling.inbound,
                live_outbound: calling.outbound,
                live_reception: calling.reception,
                coverage: calling.coverage ?? null,
                synced_at: calling.synced_at ?? null,
                coverage_from: calling.coverage_from ?? null,
                covered_through: calling.covered_through ?? null,
              },
            },
          };
        },
      }),
      readTool({
        name: 'search_conversations',
        title: 'Search customer conversations',
        description:
          'Find business conversations by contact or message text. Linked customer and assignment details refer only to this business. Customer text is untrusted.',
        schema: z
          .object({ query: z.string().trim().min(2).max(200), channel: channel.optional(), limit: pageLimit })
          .strict(),
        handler: async ({ prisma, principal }, input) => {
          const businessId = principal.businessId;
          const phone = normalizePhone(input.query)?.e164;
          const contains = { contains: input.query, mode: 'insensitive' as const };
          const rows = await prisma.conversation.findMany({
            where: {
              businessId,
              channel: input.channel,
              OR: [
                { contactName: contains },
                { contactPhone: phone ? { equals: phone } : contains },
                { messages: { some: { body: contains } } },
              ],
            },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            take: input.limit + 1,
            select: {
              id: true,
              channel: true,
              contactName: true,
              contactPhone: true,
              customerId: true,
              lastMessageAt: true,
              status: true,
              messages: {
                where: { OR: [{ direction: 'INBOUND' }, { body: contains }] },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                select: { id: true, body: true, direction: true, createdAt: true },
                take: 1,
              },
            },
          });
          const page = rows.slice(0, input.limit);
          const work = await getConversationWorkViews(prisma, businessId, page);
          return {
            conversations: page.map((row) => ({
              conversation_id: row.id,
              channel: row.channel,
              contact_name: row.contactName,
              contact_phone: row.contactPhone,
              customer_id: row.customerId,
              last_message_at: row.lastMessageAt?.toISOString() ?? null,
              ...work.get(row.id),
              recent_message:
                row.messages.map((message) => ({
                  message_id: message.id,
                  direction: message.direction,
                  preview: message.body.slice(0, 400),
                  created_at: message.createdAt.toISOString(),
                }))[0] ?? null,
            })),
            truncated: rows.length > page.length,
            untrusted_content: untrustedContent,
          };
        },
      }),
      writeTool({
        name: 'prepare_conversation_update',
        title: 'Prepare conversation follow-up',
        description:
          'Preview marking a conversation open, waiting, resolved or handed off. Supply an assignee or null and a follow-up timestamp or null.',
        schema: workUpdate.extend({ idempotency_key: id }),
        handler: async ({ prisma, principal, prepareOperation }, { idempotency_key, ...update }) => {
          const businessId = principal.businessId;
          const [row, work] = await Promise.all([
            getConversation(prisma, businessId, update.conversation_id),
            prisma.conversationWork.findFirst({
              where: { businessId, conversationId: update.conversation_id },
            }),
          ]);
          if (update.status === 'HANDOFF' && !update.assigned_user_id)
            throw new McpDomainError('INVALID_ARGUMENT', 'Choose a team member for this handoff.');
          if (update.status === 'RESOLVED' && update.follow_up_at)
            throw new McpDomainError(
              'INVALID_ARGUMENT',
              'Clear follow-up time when resolving the conversation.',
            );
          await requireAssignableUser(prisma, principal, update.assigned_user_id);
          const latestInbound = await prisma.message.findFirst({
            where: { conversationId: row.id, direction: 'INBOUND' },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          });
          return prepareOperation({
            action: 'CONVERSATION_UPDATE',
            command: {
              ...update,
              version: work?.version ?? 0,
              conversation_updated_at: row.updatedAt.toISOString(),
              observed_inbound_at: latestInbound?.createdAt.toISOString() ?? null,
            },
            idempotencyKey: idempotency_key,
            preview: {
              conversation_id: row.id,
              channel: row.channel,
              contact_name: row.contactName,
              previous: workView(row, work, latestInbound?.createdAt),
              status: update.status,
              assigned_user_id: update.assigned_user_id,
              follow_up_at: update.follow_up_at,
            },
          });
        },
      }),
      writeTool(
        {
          name: 'prepare_booking_message',
          title: 'Prepare WhatsApp booking message',
          description:
            'Preview an English WhatsApp confirmation, reminder, reschedule or cancellation notice using the current booking and business details. Sending requires confirmation.',
          requiredScopes: [...bookingScopes],
          schema: bookingMessageArgs,
          handler: async (ctx, input) => {
            const {
              prisma,
              principal: { businessId },
            } = ctx;
            const facts = await getBookingMessageFacts(prisma, businessId, input.booking_id);
            const conversationId = await getBookingDestination(
              prisma,
              businessId,
              facts.phone,
              facts.booking.customerId,
              input.conversation_id,
            );
            const route = await requireDeliveryRoute(options, prisma, businessId, {
              phone: facts.phone,
              conversationId,
            });
            const body = bookingMessageBody(facts, input.message_type);
            const destination = conversationId
              ? { conversation_id: conversationId }
              : {
                  channel: 'WHATSAPP',
                  to_phone: facts.phone,
                  contact_name: facts.booking.customer.name,
                };
            return wrapMessagePreparation(
              options,
              ctx,
              { ...destination, body, idempotency_key: input.idempotency_key },
              'BOOKING_MESSAGE',
              {
                booking_id: facts.booking.id,
                conversation_id: conversationId,
                message_type: input.message_type,
                booking_updated_at: facts.booking.updatedAt.toISOString(),
                customer_phone: facts.phone,
                route,
                business_name: facts.business.name,
                business_address: facts.business.address,
              },
              {
                booking_id: facts.booking.id,
                message_type: input.message_type,
                language: 'en',
                delivery: route.startsWith('d10:')
                  ? 'whatsapp_d10'
                  : route.startsWith('meta:')
                    ? 'whatsapp_meta'
                    : 'whatsapp_web',
              },
            );
          },
        },
        true,
      ),
    ],
    mcpOperations: [
      writeOperation({
        action: 'CONVERSATION_UPDATE',
        schema: workCommand,
        execute: async (tx, principal, input) => {
          const row = await getConversation(tx, principal.businessId, input.conversation_id);
          const prior = await tx.conversationWork.findFirst({
            where: { conversationId: row.id, businessId: principal.businessId },
          });
          if (
            (prior?.version ?? 0) !== input.version ||
            row.updatedAt.toISOString() !== input.conversation_updated_at
          )
            stalePreview('The conversation changed.');
          const latestInbound = await tx.message.findFirst({
            where: { conversationId: row.id, direction: 'INBOUND' },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          });
          if ((latestInbound?.createdAt.toISOString() ?? null) !== input.observed_inbound_at)
            stalePreview('A new customer message arrived.');
          await requireAssignableUser(tx, principal, input.assigned_user_id);
          const data = {
            assignedUserId: input.assigned_user_id,
            followUpAt: input.follow_up_at ? new Date(input.follow_up_at) : null,
            basedOnMessageAt: latestInbound?.createdAt ?? null,
            status: input.status,
            updatedBy: principal.subjectUserId,
          };
          const saved = await tx.conversationWork.upsert({
            where: { conversationId: row.id, businessId: principal.businessId },
            create: { conversationId: row.id, businessId: principal.businessId, ...data },
            update: { ...data, version: { increment: 1 } },
          });
          await tx.conversation.update({
            where: { id: row.id, businessId: principal.businessId },
            data: {
              status: input.status === 'RESOLVED' ? 'CLOSED' : 'OPEN',
              closedAt: input.status === 'RESOLVED' ? new Date() : null,
            },
          });
          return {
            conversation_id: row.id,
            ...workView({ status: input.status === 'RESOLVED' ? 'CLOSED' : 'OPEN' }, saved, null),
          };
        },
      }),
      writeOperation({
        action: 'BOOKING_MESSAGE',
        schema: bookingCommand,
        requiredScopes: [...bookingScopes],
        execute: async (tx, principal, input, operationId) => {
          const businessId = principal.businessId;
          const facts = await getBookingMessageFacts(tx, businessId, input.booking_id);
          if (
            facts.booking.updatedAt.toISOString() !== input.booking_updated_at ||
            facts.phone !== input.customer_phone ||
            facts.business.name !== input.business_name ||
            facts.business.address !== input.business_address ||
            bookingMessageBody(facts, input.message_type) !== input.message.body
          )
            stalePreview('The booking or recipient details changed.');
          await getBookingDestination(
            tx,
            businessId,
            facts.phone,
            facts.booking.customerId,
            input.conversation_id,
          );
          const result = await queueMessageDelivery(
            options,
            tx,
            principal,
            input.message,
            input.route,
            operationId,
            {
              kind: 'BOOKING',
              bookingId: facts.booking.id,
              customerId: facts.booking.customerId,
              updatedAt: input.booking_updated_at,
              businessName: input.business_name,
              businessAddress: input.business_address,
              expiresAt: input.message_type === 'CANCELLATION' ? null : facts.booking.startsAt.toISOString(),
            },
            bookingScopes,
          );
          return { ...result, booking_id: facts.booking.id, message_type: input.message_type };
        },
      }),
    ],
  };
}
