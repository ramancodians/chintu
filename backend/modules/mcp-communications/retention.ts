import { z } from 'zod';
import type { WaitlistEntry } from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import { McpDomainError, type McpDb, type McpModuleContribution } from '../mcp/contracts';
import { localDateOf } from '../business/time';
import {
  type CommunicationsOptions,
  id,
  instant,
  localDate,
  pageLimit,
  readTool,
  stalePreview,
  untrustedContent,
  wrapMessagePreparation,
  wrappedMessage,
  writeOperation,
  writeTool,
} from './context';
import { queueMessageDelivery, requireDeliveryRoute, resolveWhatsAppConversation } from './delivery';

const DAYS_90 = 90 * 86_400_000;
export const preferencePurpose = z.enum(['BOOKING', 'REVIEW', 'MARKETING']);
const whatsappChannel = 'WHATSAPP';
const contactPreference = z
  .object({
    customer_id: id,
    purpose: preferencePurpose,
    opted_in: z.boolean(),
    source: z.enum(['CUSTOMER_REQUEST', 'IN_PERSON', 'WEB_FORM', 'WHATSAPP_MESSAGE', 'IMPORTED_EVIDENCE']),
  })
  .strict();
const preferenceCommand = contactPreference.extend({
  destination: z.string().nullable(),
  updated_at: instant.nullable(),
});

const waitlistStatus = z.enum(['WAITING', 'OFFERED', 'FULFILLED', 'CANCELLED']);
const waitlistFields = z
  .object({
    entry_id: id.optional(),
    customer_id: id,
    service_id: id.nullable(),
    booking_id: id.nullable(),
    from_local: localDate,
    to_local: localDate,
    status: waitlistStatus,
    notes: z.string().trim().min(1).max(500).nullable(),
  })
  .strict();
const waitlistCommand = waitlistFields.extend({
  version: z.number().int().nonnegative(),
  timezone: z.string(),
});

const reviewRequestInput = z.object({ booking_id: id, idempotency_key: id }).strict();
const reviewCommand = z
  .object({
    booking_id: id,
    customer_id: id,
    customer_phone: z.string(),
    booking_updated_at: instant,
    review_link: z.url(),
    route: z.string(),
    message: wrappedMessage,
  })
  .strict();

export async function getContactTarget(db: McpDb, businessId: string, customerId: string) {
  const customer = await db.customer.findFirst({
    where: { id: customerId, businessId },
    select: { id: true, name: true, status: true, phone: true },
  });
  if (!customer) throw new McpDomainError('NOT_FOUND', 'Customer not found in this business.');
  return { ...customer, destination: customer.phone ? (normalizePhone(customer.phone)?.e164 ?? null) : null };
}

export async function getPreference(
  db: McpDb,
  businessId: string,
  customerId: string,
  purpose: z.output<typeof preferencePurpose>,
) {
  return db.communicationPreference.findUnique({
    where: {
      businessId_customerId_channel_purpose: {
        businessId,
        customerId,
        channel: whatsappChannel,
        purpose,
      },
    },
  });
}

function waitlistView(row: WaitlistEntry) {
  return {
    entry_id: row.id,
    customer_id: row.customerId,
    service_id: row.serviceId,
    booking_id: row.bookingId,
    from_local: row.fromLocal,
    to_local: row.toLocal,
    status: row.status,
    notes: row.notes,
    version: row.version,
    updated_at: row.updatedAt.toISOString(),
  };
}

async function validateWaitlist(
  db: McpDb,
  businessId: string,
  timezone: string,
  input: z.output<typeof waitlistFields>,
) {
  const today = localDateOf(new Date(), timezone);
  if (
    input.to_local < input.from_local ||
    (Date.parse(input.to_local) - Date.parse(input.from_local)) / 86_400_000 > 365
  )
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose an ordered date range spanning at most 365 days.');
  if (['WAITING', 'OFFERED'].includes(input.status) && input.to_local < today)
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'An active waitlist entry must include today or a future date.',
    );
  if (!input.entry_id && input.status !== 'WAITING')
    throw new McpDomainError('INVALID_ARGUMENT', 'Create a new waitlist entry in WAITING status.');
  const [customer, service, booking, row] = await Promise.all([
    getContactTarget(db, businessId, input.customer_id),
    input.service_id
      ? db.service.findFirst({
          where: { id: input.service_id, businessId },
          select: { active: true, name: true },
        })
      : null,
    input.booking_id
      ? db.booking.findFirst({
          where: { id: input.booking_id, businessId, customerId: input.customer_id },
          select: { serviceId: true, status: true },
        })
      : null,
    input.entry_id ? db.waitlistEntry.findFirst({ where: { id: input.entry_id, businessId } }) : null,
  ]);
  if (!row && input.entry_id)
    throw new McpDomainError('NOT_FOUND', 'Waitlist entry not found in this business.');
  if (row && row.customerId !== input.customer_id)
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'The customer cannot be changed on an existing waitlist entry.',
    );
  if (customer.status !== 'ACTIVE' && input.status !== 'CANCELLED')
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose an active customer or cancel this entry.');
  if (input.service_id && (!service || (!service.active && ['WAITING', 'OFFERED'].includes(input.status))))
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose a service available in this business.');
  if (input.booking_id && (!booking || (input.service_id && input.service_id !== booking.serviceId)))
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'The linked booking must belong to this customer and service.',
    );
  if (
    input.status === 'FULFILLED' &&
    (!booking || !['SCHEDULED', 'CONFIRMED', 'COMPLETED'].includes(booking.status))
  )
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'Link a live or completed booking to mark the entry fulfilled.',
    );
  return { row, customerName: customer.name, serviceName: service?.name ?? null };
}

async function getReviewFacts(
  options: CommunicationsOptions,
  db: McpDb,
  businessId: string,
  bookingId: string,
) {
  const now = new Date();
  const start = new Date(now.getTime() - DAYS_90);
  const [booking, link, business] = await Promise.all([
    db.booking.findFirst({
      where: { id: bookingId, businessId, status: 'COMPLETED', endsAt: { gte: start, lte: now } },
      select: { id: true, customerId: true, updatedAt: true },
    }),
    options.getBusinessReviewLink(db, businessId),
    db.business.findUnique({ where: { id: businessId }, select: { name: true } }),
  ]);
  if (!booking || !business)
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'Choose a booking completed in this business during the past 90 days.',
    );
  if (!link)
    throw new McpDomainError(
      'CHANNEL_UNAVAILABLE',
      'Save this business’s official Google review link first.',
    );
  const [customer, preference, previous] = await Promise.all([
    getContactTarget(db, businessId, booking.customerId),
    getPreference(db, businessId, booking.customerId, 'REVIEW'),
    db.businessReviewRequest.findFirst({
      where: {
        businessId,
        customerId: booking.customerId,
        status: { in: ['PENDING', 'ACCEPTED', 'UNCERTAIN'] },
        OR: [{ bookingId }, { createdAt: { gte: start } }],
      },
      select: { messageId: true, bookingId: true, status: true },
    }),
  ]);
  if (
    customer.status !== 'ACTIVE' ||
    !customer.destination ||
    !preference?.optedIn ||
    preference.destination !== customer.destination
  )
    throw new McpDomainError(
      'FORBIDDEN',
      'A current explicit WhatsApp review-request preference is required for this customer.',
    );
  const [conversation, optOut] = await Promise.all([
    resolveWhatsAppConversation(db, businessId, customer.destination, undefined, customer.id),
    db.communicationPreference.findFirst({
      where: {
        businessId,
        channel: whatsappChannel,
        purpose: 'REVIEW',
        destination: customer.destination,
        optedIn: false,
      },
      select: { customerId: true },
    }),
  ]);
  if (optOut) throw new McpDomainError('FORBIDDEN', 'This number has opted out of WhatsApp review requests.');
  const body = `Thank you for visiting ${business.name}. If you would like to share your honest experience, you can leave a Google review here: ${link.url}`;
  return {
    booking,
    link,
    customer,
    destination: customer.destination,
    body,
    previous,
    conversationId: conversation?.id ?? null,
  };
}

export function createRetentionContribution(options: CommunicationsOptions): Required<McpModuleContribution> {
  const customerRead = 'biz:customers:read' as const;
  const customerWrite = 'biz:customers:write' as const;
  const bookingRead = 'biz:bookings:read' as const;
  const reviewScopes = [customerRead, bookingRead];
  return {
    mcpTools: [
      readTool({
        name: 'list_waitlist',
        title: 'List customers waiting for availability',
        description:
          'List business customers waiting for appointments that overlap the requested local date or service. No messages are sent.',
        requiredScopes: [customerRead, bookingRead],
        schema: z
          .object({
            service_id: id.optional(),
            on_local: localDate.optional(),
            status: waitlistStatus.default('WAITING'),
            limit: pageLimit,
          })
          .strict(),
        handler: async ({ prisma, principal }, input) => {
          const day = input.on_local ?? localDateOf(new Date(), principal.timezone);
          const rows = await prisma.waitlistEntry.findMany({
            where: {
              businessId: principal.businessId,
              status: input.status,
              ...(input.service_id ? { serviceId: input.service_id } : {}),
              ...(input.on_local
                ? { fromLocal: { lte: day }, toLocal: { gte: day } }
                : ['WAITING', 'OFFERED'].includes(input.status)
                  ? { toLocal: { gte: day } }
                  : {}),
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: input.limit + 1,
          });
          return {
            entries: rows.slice(0, input.limit).map(waitlistView),
            timezone: principal.timezone,
            truncated: rows.length > input.limit,
            untrusted_content: untrustedContent,
          };
        },
      }),
      writeTool({
        name: 'prepare_waitlist_update',
        title: 'Prepare a waitlist entry',
        description:
          'Preview creating or updating a customer’s local-date preferences and waitlist status. This creates no booking and sends no message.',
        requiredScopes: [customerRead, bookingRead],
        schema: waitlistFields.extend({ idempotency_key: id }),
        handler: async ({ prisma, principal, prepareOperation }, { idempotency_key, ...input }) => {
          const { row, customerName, serviceName } = await validateWaitlist(
            prisma,
            principal.businessId,
            principal.timezone,
            input,
          );
          return prepareOperation({
            action: 'WAITLIST_UPDATE',
            idempotencyKey: idempotency_key,
            command: { ...input, version: row?.version ?? 0, timezone: principal.timezone },
            preview: {
              previous: row ? waitlistView(row) : null,
              next: input,
              customer_name: customerName,
              service_name: serviceName,
              timezone: principal.timezone,
            },
          });
        },
      }),
      writeTool({
        name: 'prepare_contact_preference',
        title: 'Prepare a customer WhatsApp preference',
        description:
          'Record an explicit customer opt-in or opt-out for booking messages, review requests or marketing on their current WhatsApp number. Record only consent actually received.',
        ownerOnly: true,
        requiredScopes: [customerRead, customerWrite],
        schema: contactPreference.extend({ idempotency_key: id }),
        handler: async ({ prisma, principal, prepareOperation }, { idempotency_key, ...input }) => {
          const businessId = principal.businessId;
          const [customer, previous] = await Promise.all([
            getContactTarget(prisma, businessId, input.customer_id),
            getPreference(prisma, businessId, input.customer_id, input.purpose),
          ]);
          if (input.opted_in && (customer.status !== 'ACTIVE' || !customer.destination))
            throw new McpDomainError(
              'INVALID_ARGUMENT',
              'Opt-in requires an active customer with a valid phone number.',
            );
          return prepareOperation({
            action: 'CONTACT_PREFERENCE',
            idempotencyKey: idempotency_key,
            command: {
              ...input,
              destination: customer.destination,
              updated_at: previous?.updatedAt.toISOString() ?? null,
            },
            preview: {
              ...input,
              customer_name: customer.name,
              destination: customer.destination,
              channel: whatsappChannel,
              prior_opted_in: previous?.optedIn ?? null,
            },
          });
        },
      }),
      writeTool(
        {
          name: 'prepare_review_request',
          title: 'Prepare a neutral review request',
          description:
            'Preview one optional, neutral Google review request after a completed visit. This uses the business’s saved official link and the customer’s explicit WhatsApp preference. Apply the same eligibility across customers.',
          ownerOnly: true,
          requiredScopes: reviewScopes,
          schema: reviewRequestInput,
          handler: async (ctx, input) => {
            const businessId = ctx.principal.businessId;
            const facts = await getReviewFacts(options, ctx.prisma, businessId, input.booking_id);
            if (facts.previous)
              return {
                status: 'already_requested',
                previous_booking_id: facts.previous.bookingId,
                message_id: facts.previous.messageId,
              };
            const route = await requireDeliveryRoute(options, ctx.prisma, businessId, {
              phone: facts.destination,
              conversationId: facts.conversationId,
            });
            return wrapMessagePreparation(
              options,
              ctx,
              {
                ...(facts.conversationId
                  ? { conversation_id: facts.conversationId }
                  : {
                      channel: whatsappChannel,
                      to_phone: facts.destination,
                      contact_name: facts.customer.name,
                    }),
                body: facts.body,
                idempotency_key: input.idempotency_key,
              },
              'REVIEW_REQUEST',
              {
                booking_id: facts.booking.id,
                customer_id: facts.customer.id,
                customer_phone: facts.destination,
                booking_updated_at: facts.booking.updatedAt.toISOString(),
                review_link: facts.link.url,
                route,
              },
              {
                booking_id: facts.booking.id,
                review_link: facts.link.url,
                language: 'en',
                delivery: route.startsWith('meta:') ? 'whatsapp_meta' : 'whatsapp_web',
              },
            );
          },
        },
        true,
      ),
    ],
    mcpOperations: [
      writeOperation({
        action: 'WAITLIST_UPDATE',
        schema: waitlistCommand,
        requiredScopes: [customerRead, bookingRead],
        execute: async (tx, principal, input) => {
          const businessId = principal.businessId;
          if (principal.timezone !== input.timezone) stalePreview('Business timezone changed.');
          const { row } = await validateWaitlist(tx, businessId, principal.timezone, input);
          if ((row?.version ?? 0) !== input.version) stalePreview('The waitlist entry changed.');
          const data = {
            customerId: input.customer_id,
            serviceId: input.service_id,
            bookingId: input.booking_id,
            fromLocal: input.from_local,
            toLocal: input.to_local,
            status: input.status,
            notes: input.notes,
            updatedBy: principal.subjectUserId,
          };
          if (!row) {
            const duplicate = await tx.waitlistEntry.findFirst({
              where: {
                businessId,
                customerId: input.customer_id,
                serviceId: input.service_id,
                status: { in: ['WAITING', 'OFFERED'] },
                fromLocal: { lte: input.to_local },
                toLocal: { gte: input.from_local },
              },
              select: { id: true },
            });
            if (duplicate)
              throw new McpDomainError('CONFLICT', 'An active waitlist entry already overlaps this range.', {
                entry_id: duplicate.id,
              });
          }
          const next = row
            ? await tx.waitlistEntry.update({
                where: { id: row.id, businessId },
                data: { ...data, version: { increment: 1 } },
              })
            : await tx.waitlistEntry.create({ data: { businessId, ...data } });
          return { entry: waitlistView(next) };
        },
      }),
      writeOperation({
        action: 'CONTACT_PREFERENCE',
        schema: preferenceCommand,
        ownerOnly: true,
        requiredScopes: [customerRead, customerWrite],
        execute: async (tx, principal, input) => {
          const businessId = principal.businessId;
          const [customer, prior] = await Promise.all([
            getContactTarget(tx, businessId, input.customer_id),
            getPreference(tx, businessId, input.customer_id, input.purpose),
          ]);
          if (
            (prior?.updatedAt.toISOString() ?? null) !== input.updated_at ||
            customer.destination !== input.destination ||
            (input.opted_in && (customer.status !== 'ACTIVE' || !customer.destination))
          )
            stalePreview('The contact record or preference changed.');
          const key = {
            businessId,
            customerId: input.customer_id,
            channel: whatsappChannel,
            purpose: input.purpose,
          };
          const data = {
            optedIn: input.opted_in,
            destination: input.destination,
            source: input.source,
            updatedBy: principal.subjectUserId,
          };
          const result = await tx.communicationPreference.upsert({
            where: { businessId_customerId_channel_purpose: key },
            create: { ...key, ...data },
            update: data,
          });
          return {
            customer_id: result.customerId,
            channel: result.channel,
            purpose: result.purpose,
            opted_in: result.optedIn,
            updated_at: result.updatedAt.toISOString(),
          };
        },
      }),
      writeOperation({
        action: 'REVIEW_REQUEST',
        schema: reviewCommand,
        ownerOnly: true,
        requiredScopes: reviewScopes,
        execute: async (tx, principal, input, operationId) => {
          const businessId = principal.businessId;
          const facts = await getReviewFacts(options, tx, businessId, input.booking_id);
          if (facts.previous) stalePreview('A review request was already made for this customer.');
          if (
            facts.customer.id !== input.customer_id ||
            facts.destination !== input.customer_phone ||
            facts.booking.updatedAt.toISOString() !== input.booking_updated_at ||
            facts.link.url !== input.review_link ||
            facts.body !== input.message.body
          )
            stalePreview('The recipient, booking, or review link changed.');
          const result = await queueMessageDelivery(
            options,
            tx,
            principal,
            input.message,
            input.route,
            operationId,
            {
              kind: 'REVIEW',
              bookingId: facts.booking.id,
              customerId: facts.customer.id,
              updatedAt: input.booking_updated_at,
              reviewLink: input.review_link,
            },
            reviewScopes,
            true,
          );
          const key = { businessId, bookingId: facts.booking.id };
          const data = {
            customerId: facts.customer.id,
            operationId,
            status: 'PENDING',
            messageId: result.message_id,
          };
          await tx.businessReviewRequest.upsert({
            where: { businessId_bookingId: key },
            create: { ...key, ...data },
            update: { ...data, createdAt: new Date() },
          });
          return {
            ...result,
            booking_id: facts.booking.id,
            review_request_status: 'queued',
          };
        },
      }),
    ],
  };
}
