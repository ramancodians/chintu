import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CommunicationDelivery, Prisma, PrismaClient } from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import {
  McpDomainError,
  type JsonObject,
  type McpDb,
  type McpPrincipal,
  type McpScope,
} from '../mcp/contracts';
import { activeMetaCredentials, metaGraphConfigured, sendBoundMetaText } from './campaign-meta';
import {
  type CommunicationsOptions,
  communicationRead,
  communicationWrite,
  id,
  instant,
  readTool,
  requireWhatsAppTextDestination,
  stalePreview,
} from './context';

const DAY_MS = 86_400_000;
const SENDING_STALE_MS = 120_000;
const LINKED_DEVICE_TIMEOUT_MS = 12_000;
const routedMessage = z
  .object({
    conversation_id: id.nullable(),
    channel: z.literal('WHATSAPP'),
    contact_phone: z.string().min(1).max(64),
    contact_name: z.string().max(200).nullable(),
    body: z.string().min(1).max(4000),
    body_sha256: z.string().length(64),
  })
  .strict();
const bookingContext = z.object({ bookingId: id, customerId: id, updatedAt: instant });
const deliveryContext = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('DIRECT') }).strict(),
  bookingContext
    .extend({
      kind: z.literal('BOOKING'),
      businessName: z.string(),
      businessAddress: z.string().nullable(),
      expiresAt: instant.nullable(),
    })
    .strict(),
  bookingContext.extend({ kind: z.literal('REVIEW'), reviewLink: z.url() }).strict(),
]);
export type DeliveryContext = z.output<typeof deliveryContext>;
type DeliveryResult =
  | { status: 'ACCEPTED'; providerMessageId: string }
  | { status: 'REJECTED' | 'FAILED' | 'UNCERTAIN'; detail: string };

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function directMessageWorkerEnabled() {
  return process.env.D10_LITE_MCP_MESSAGE_WORKER !== 'false';
}

export async function requireDeliveryRoute(
  options: CommunicationsOptions,
  db: McpDb,
  businessId: string,
  target: { phone: string; conversationId?: string | null },
) {
  if (!directMessageWorkerEnabled())
    throw new McpDomainError('CHANNEL_UNAVAILABLE', 'The direct message delivery worker is disabled.');
  const route = await requireWhatsAppTextDestination(options, db, businessId, target);
  if (route.startsWith('meta:') && !metaGraphConfigured(options.graphApiVersion))
    throw new McpDomainError('CHANNEL_UNAVAILABLE', 'The Meta provider is unavailable for direct messages.');
  return route;
}

export async function resolveWhatsAppConversation(
  db: McpDb,
  businessId: string,
  destination: string,
  requestedId: string | null | undefined,
  customerId?: string,
) {
  const row = requestedId
    ? await db.conversation.findFirst({
        where: { id: requestedId, businessId, channel: 'WHATSAPP', contactPhone: destination },
      })
    : await db.conversation.findUnique({
        where: {
          businessId_channel_contactPhone: { businessId, channel: 'WHATSAPP', contactPhone: destination },
        },
      });
  if (requestedId && !row) stalePreview('The conversation or recipient changed.');
  if (row?.customerId && customerId && row.customerId !== customerId)
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'This number is associated with a different customer in the inbox. Resolve the ambiguity before sending.',
    );
  return row;
}

function view(row: CommunicationDelivery) {
  return {
    delivery_id: row.id,
    message_id: row.messageId,
    operation_id: row.operationId,
    status: row.status.toLowerCase(),
    channel: 'WHATSAPP',
    provider_message_id: row.providerMessageId,
    created_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
    detail: row.detail,
  };
}

export const messageDeliveryTool = readTool({
  name: 'get_message_delivery',
  title: 'Check confirmed message delivery',
  description:
    'Look up an approved WhatsApp send by delivery ID or commit operation ID. Check this after returning a queued result. Uncertain outcomes require provider reconciliation before retrying.',
  schema: z.object({ delivery_id: id.optional(), operation_id: id.optional() }).strict(),
  handler: async ({ prisma, principal }, input) => {
    if (Boolean(input.delivery_id) === Boolean(input.operation_id))
      throw new McpDomainError('INVALID_ARGUMENT', 'Give exactly one of delivery_id or operation_id.');
    const row = await prisma.communicationDelivery.findFirst({
      where: { businessId: principal.businessId, id: input.delivery_id, operationId: input.operation_id },
    });
    if (!row) throw new McpDomainError('NOT_FOUND', 'Message delivery not found in this business.');
    const message = await prisma.message.findFirst({
      where: { id: row.messageId, conversation: { businessId: row.businessId } },
      select: { status: true },
    });
    return {
      ...view(row),
      message_status: message?.status.toLowerCase() ?? null,
      retry_requires_reconciliation: row.status === 'UNCERTAIN',
    };
  },
});

export async function queueMessageDelivery(
  options: CommunicationsOptions,
  tx: Prisma.TransactionClient,
  principal: McpPrincipal,
  raw: JsonObject,
  route: string,
  operationId: string,
  context: DeliveryContext,
  requiredScopes: readonly McpScope[] = [],
  ownerOnly = false,
) {
  const message = routedMessage.parse(raw);
  const businessId = principal.businessId;
  if (hash(message.body) !== message.body_sha256) stalePreview('The message body changed.');
  const expectedCustomer = context.kind !== 'DIRECT' ? context.customerId : undefined;
  const existing = await resolveWhatsAppConversation(
    tx,
    businessId,
    message.contact_phone,
    message.conversation_id,
    expectedCustomer,
  );
  if (existing && expectedCustomer === undefined && existing.contactName !== message.contact_name)
    stalePreview('The recipient name changed.');
  const currentRoute = await requireDeliveryRoute(options, tx, businessId, {
    phone: message.contact_phone,
    conversationId: existing?.id,
  });
  if (currentRoute !== route) stalePreview('The approved sending account changed.');
  const pending = await tx.communicationDelivery.findFirst({
    where: {
      businessId,
      destination: message.contact_phone,
      bodyHash: message.body_sha256,
      OR: [
        { status: 'UNCERTAIN' },
        { status: { in: ['QUEUED', 'SENDING'] }, createdAt: { gte: new Date(Date.now() - DAY_MS) } },
      ],
    },
  });
  if (pending)
    throw new McpDomainError(
      'CONFLICT',
      'The same message already has a queued or uncertain attempt. Check the existing delivery receipt. Reconcile uncertain sends with the provider.',
      { delivery_id: pending.id, delivery: view(pending) },
    );
  const conversation =
    existing ??
    (await tx.conversation.create({
      data: {
        businessId,
        channel: 'WHATSAPP',
        contactPhone: message.contact_phone,
        contactName: message.contact_name,
        customerId: expectedCustomer,
      },
    }));
  const row = await tx.message.create({
    data: {
      conversationId: conversation.id,
      direction: 'OUTBOUND',
      author: 'STAFF',
      authorUserId: principal.subjectUserId,
      body: message.body,
      status: 'QUEUED',
      metadata: { source: 'mcp', operationId, clientId: principal.clientId },
    },
  });
  const delivery = await tx.communicationDelivery.create({
    data: {
      businessId,
      conversationId: conversation.id,
      messageId: row.id,
      operationId,
      subjectUserId: principal.subjectUserId,
      grantId: principal.grantId,
      clientId: principal.clientId,
      requiredScopes: {
        scopes: [...new Set([communicationRead, communicationWrite, ...requiredScopes])],
        ownerOnly,
      },
      destination: message.contact_phone,
      route,
      bodyHash: message.body_sha256,
      context,
    },
  });
  return {
    ...view(delivery),
    conversation_id: conversation.id,
    message: { id: row.id, status: 'QUEUED' },
    delivered_to_provider: false,
    next_step: 'Use get_message_delivery to check the provider outcome.',
  };
}

export async function canStillSend(
  db: McpDb,
  row: Pick<
    CommunicationDelivery,
    'requiredScopes' | 'businessId' | 'subjectUserId' | 'grantId' | 'clientId'
  >,
) {
  const required = z
    .object({ scopes: z.array(z.string()), ownerOnly: z.boolean() })
    .parse(row.requiredScopes);
  const owner = await db.business.findUnique({ where: { id: row.businessId }, select: { userId: true } });
  if (!owner) return false;
  if (owner.userId !== row.subjectUserId) {
    if (required.ownerOnly) return false;
    const membership = await db.businessMembership.findUnique({
      where: { businessId_userId: { businessId: row.businessId, userId: row.subjectUserId } },
      select: { status: true, scopes: true },
    });
    const scopes = membership?.scopes;
    if (
      membership?.status !== 'ACTIVE' ||
      !Array.isArray(scopes) ||
      !required.scopes.every((scope) => scopes.includes(scope))
    )
      return false;
  }
  if (row.grantId === 'session' && row.clientId === 'webmcp') return true;
  const grant = await db.mcpGrant.findFirst({
    where: {
      id: row.grantId,
      clientId: row.clientId,
      businessId: row.businessId,
      subjectUserId: row.subjectUserId,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { scopes: true },
  });
  const scopes = grant?.scopes;
  return Array.isArray(scopes) && required.scopes.every((scope) => scopes.includes(scope));
}

async function recordStillMatches(
  options: CommunicationsOptions,
  db: McpDb,
  row: CommunicationDelivery,
  context: DeliveryContext,
) {
  const expectedCustomer = context.kind !== 'DIRECT' ? context.customerId : undefined;
  await resolveWhatsAppConversation(
    db,
    row.businessId,
    row.destination,
    row.conversationId,
    expectedCustomer,
  );
  if (context.kind === 'DIRECT') return true;
  const [customer, booking] = await Promise.all([
    db.customer.findFirst({
      where: { id: context.customerId, businessId: row.businessId, status: 'ACTIVE' },
      select: { phone: true },
    }),
    db.booking.findFirst({
      where: { id: context.bookingId, businessId: row.businessId, customerId: context.customerId },
      select: { updatedAt: true, status: true },
    }),
  ]);
  if (
    !customer?.phone ||
    normalizePhone(customer.phone)?.e164 !== row.destination ||
    booking?.updatedAt.toISOString() !== context.updatedAt
  )
    return false;
  if (context.kind === 'BOOKING') {
    const business = await db.business.findUnique({
      where: { id: row.businessId },
      select: { name: true, address: true },
    });
    const preference = await db.communicationPreference.findFirst({
      where: {
        businessId: row.businessId,
        channel: 'WHATSAPP',
        purpose: 'BOOKING',
        optedIn: false,
        OR: [{ customerId: context.customerId }, { destination: row.destination }],
      },
      select: { customerId: true },
    });
    return (
      !preference &&
      business?.name === context.businessName &&
      business.address === context.businessAddress &&
      (!context.expiresAt || new Date(context.expiresAt) > new Date())
    );
  }
  const [link, preference, optOut] = await Promise.all([
    options.getBusinessReviewLink(db, row.businessId),
    db.communicationPreference.findUnique({
      where: {
        businessId_customerId_channel_purpose: {
          businessId: row.businessId,
          customerId: context.customerId,
          channel: 'WHATSAPP',
          purpose: 'REVIEW',
        },
      },
    }),
    db.communicationPreference.findFirst({
      where: {
        businessId: row.businessId,
        channel: 'WHATSAPP',
        purpose: 'REVIEW',
        destination: row.destination,
        optedIn: false,
      },
    }),
  ]);
  return (
    booking?.status === 'COMPLETED' &&
    link?.url === context.reviewLink &&
    preference?.optedIn &&
    preference.destination === row.destination &&
    !optOut
  );
}

async function dispatch(
  options: CommunicationsOptions,
  db: McpDb,
  row: CommunicationDelivery,
): Promise<DeliveryResult> {
  let body: string;
  let credentials: Awaited<ReturnType<typeof activeMetaCredentials>>['credentials'] | undefined;
  try {
    const context = deliveryContext.parse(row.context);
    const message = await db.message.findFirst({
      where: {
        id: row.messageId,
        direction: 'OUTBOUND',
        status: 'QUEUED',
        conversationId: row.conversationId,
        conversation: { businessId: row.businessId },
      },
      select: { body: true },
    });
    if (
      !message ||
      hash(message.body) !== row.bodyHash ||
      !(await canStillSend(db, row)) ||
      !(await recordStillMatches(options, db, row, context))
    )
      return { status: 'REJECTED', detail: 'approved_message_access_or_customer_changed' };
    const route = await requireDeliveryRoute(options, db, row.businessId, {
      phone: row.destination,
      conversationId: row.conversationId,
    });
    if (route !== row.route) return { status: 'REJECTED', detail: 'approved_sending_account_changed' };
    if (route.startsWith('meta:')) {
      const { account, credentials: connection } = await activeMetaCredentials(options, row.businessId);
      const connectedRoute = `meta:${account.id}:${account.phoneNumberId}:${account.connectedAt?.toISOString() ?? ''}`;
      if (connectedRoute !== route) return { status: 'REJECTED', detail: 'approved_sending_account_changed' };
      credentials = connection;
    }
    body = message.body;
  } catch (error) {
    return {
      status: 'REJECTED',
      detail: error instanceof McpDomainError ? error.code.toLowerCase() : 'message_preflight_unavailable',
    };
  }
  if (credentials)
    return sendBoundMetaText(options.graphApiVersion, credentials, row.destination, body, options.fetchMeta);
  if (row.route.startsWith('d10:')) {
    const d10 = options.whatsApp.d10;
    if (d10?.businessId !== row.businessId || row.route !== `d10:${d10.phoneNumberId}`) {
      return { status: 'REJECTED', detail: 'approved_sending_account_changed' };
    }
    const result = await d10.send({ kind: 'text', requestId: row.messageId, to: row.destination, body });
    if (result.status === 'accepted')
      return { status: 'ACCEPTED', providerMessageId: result.providerMessageId };
    if (result.status === 'rejected') return { status: 'REJECTED', detail: 'd10_whatsapp_send_rejected' };
    return { status: 'UNCERTAIN', detail: 'd10_whatsapp_receipt_unconfirmed' };
  }
  const web = await options.whatsApp.web.status(row.businessId);
  if (
    web.status !== 'connected' ||
    !options.whatsApp.web.isConnected(row.businessId) ||
    `web:${web.connectedAt ?? ''}` !== row.route
  )
    return { status: 'REJECTED', detail: 'approved_sending_account_changed' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const providerMessageId = await Promise.race([
      options.whatsApp.web.sendText(row.businessId, row.destination, body),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LINKED_DEVICE_TIMEOUT_MS);
      }),
    ]);
    return providerMessageId
      ? { status: 'ACCEPTED', providerMessageId }
      : { status: 'UNCERTAIN', detail: 'linked_device_receipt_missing' };
  } catch {
    return { status: 'UNCERTAIN', detail: 'linked_device_receipt_unconfirmed' };
  } finally {
    clearTimeout(timer);
  }
}

async function finishDelivery(prisma: PrismaClient, row: CommunicationDelivery, result: DeliveryResult) {
  const finishedAt = new Date();
  const accepted = result.status === 'ACCEPTED';
  const uncertain = result.status === 'UNCERTAIN';
  await prisma.$transaction(async (tx) => {
    const changed = await tx.communicationDelivery.updateMany({
      where: { id: row.id, businessId: row.businessId, status: 'SENDING' },
      data: {
        status: result.status,
        providerMessageId: accepted ? result.providerMessageId : null,
        detail: accepted ? null : result.detail,
        finishedAt,
      },
    });
    if (!changed.count) return;
    await tx.message.updateMany({
      where: { id: row.messageId, conversationId: row.conversationId },
      data: accepted
        ? { status: 'SENT', providerMessageId: result.providerMessageId, sentAt: finishedAt }
        : uncertain
          ? { failureMessage: result.detail }
          : { status: 'FAILED', failedAt: finishedAt, failureMessage: result.detail },
    });
    await tx.businessReviewRequest.updateMany({
      where: { operationId: row.operationId, businessId: row.businessId },
      data: { status: accepted ? 'ACCEPTED' : uncertain ? 'UNCERTAIN' : 'FAILED' },
    });
    if (accepted)
      await tx.conversation.updateMany({
        where: {
          id: row.conversationId,
          businessId: row.businessId,
          OR: [{ lastMessageAt: null }, { lastMessageAt: { lte: finishedAt } }],
        },
        data: { lastMessageAt: finishedAt },
      });
  });
}

export async function runMessageDelivery(prisma: PrismaClient, options: CommunicationsOptions) {
  if (!directMessageWorkerEnabled()) return;
  const now = new Date();
  const stale = await prisma.communicationDelivery.findMany({
    where: { status: 'SENDING', startedAt: { lt: new Date(now.getTime() - SENDING_STALE_MS) } },
    take: 25,
  });
  for (const row of stale)
    await finishDelivery(prisma, row, {
      status: 'UNCERTAIN',
      detail: 'provider_receipt_unknown_do_not_retry',
    });
  const row = await prisma.communicationDelivery.findFirst({
    where: { status: 'QUEUED' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (!row) return;
  const claimed = await prisma.communicationDelivery.updateMany({
    where: { id: row.id, businessId: row.businessId, status: 'QUEUED' },
    data: { status: 'SENDING', startedAt: new Date() },
  });
  if (!claimed.count) return;
  const result =
    row.createdAt.getTime() < now.getTime() - DAY_MS
      ? ({ status: 'REJECTED', detail: 'approved_message_expired' } as const)
      : await dispatch(options, prisma, row);
  await finishDelivery(prisma, row, result);
}
