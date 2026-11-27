import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import type { McpPrincipal } from '../mcp/contracts';
import { missedCallWhere } from '../mcp-communications/calling';
import { bookingDays, businessSummary } from '../business';
import { addLocalDays, localDateOf, startOfLocalDay, toOffsetIso } from '../business/time';
import { limit, tool } from './tools';

async function followUpQueue(db: PrismaClient, principal: McpPrincipal, take: number, now = new Date()) {
  const { businessId, scopes, timezone } = principal;
  const communication = scopes.includes('biz:communications:read');
  const billing = scopes.includes('biz:billing:read');
  const customer = scopes.includes('biz:customers:read');
  const website = scopes.includes('biz:website:read');
  const membership =
    customer && principal.subjectUserId !== principal.businessOwnerUserId
      ? await db.businessMembership.findFirst({
          where: { businessId, userId: principal.subjectUserId, status: 'ACTIVE' },
          select: { role: true },
        })
      : null;
  const canSeeAllTasks =
    principal.subjectUserId === principal.businessOwnerUserId || membership?.role === 'MANAGER';
  const from = new Date(now.getTime() - 7 * 86_400_000);
  const [conversations, leads, tasks, links, calls, inquiries] = await Promise.all([
    communication
      ? db.conversation.findMany({
          where: {
            businessId,
            lastMessageAt: { gte: from },
            status: 'OPEN',
            messages: { some: { direction: 'INBOUND' } },
          },
          select: {
            id: true,
            channel: true,
            contactName: true,
            lastMessageAt: true,
            messages: {
              where: {
                OR: [
                  { direction: 'INBOUND' },
                  {
                    direction: 'OUTBOUND',
                    status: { in: ['SENT', 'DELIVERED', 'READ'] },
                    author: { in: ['STAFF', 'AI'] },
                  },
                ],
              },
              select: { direction: true, createdAt: true, providerMessageId: true },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: 10,
            },
          },
          orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
          take: 200,
        })
      : [],
    customer
      ? db.salesLead.findMany({
          where: { businessId, stage: { in: ['NEW', 'CONTACTED', 'BOOKED'] }, followUpAt: { lte: now } },
          orderBy: [{ followUpAt: 'asc' }, { id: 'asc' }],
          select: { id: true, title: true, followUpAt: true, nextStep: true, assignedUserId: true },
          take: take + 1,
        })
      : [],
    customer
      ? db.salesTask.findMany({
          where: {
            businessId,
            status: { in: ['OPEN', 'IN_PROGRESS'] },
            dueAt: { lte: now },
            ...(canSeeAllTasks
              ? {}
              : {
                  OR: [{ assignedUserId: principal.subjectUserId }, { createdBy: principal.subjectUserId }],
                }),
          },
          orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
          select: { id: true, title: true, dueAt: true, assignedUserId: true },
          take: take + 1,
        })
      : [],
    billing
      ? db.payment.findMany({
          where: { businessId, status: 'PENDING', paymentLinkUrl: { not: null } },
          select: { id: true, amount: true, currency: true, payerName: true, createdAt: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: take + 1,
        })
      : [],
    communication
      ? db.call.findMany({
          where: { businessId, ...missedCallWhere, completedAt: { gte: from, lte: now } },
          select: { id: true, displayName: true, remoteNumber: true, completedAt: true },
          orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
          take: 100,
        })
      : [],
    website
      ? db.websiteInquiry.findMany({
          where: { businessId, createdAt: { gte: from, lte: now } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 101,
          select: { id: true, name: true, kind: true, createdAt: true },
        })
      : [],
  ]);
  const [conversationUpdates, callbackTasks, trackedInquiries] = await Promise.all([
    conversations.length
      ? db.conversationWork.findMany({
          where: { businessId, conversationId: { in: conversations.map(({ id }) => id) } },
          select: {
            conversationId: true,
            status: true,
            assignedUserId: true,
            basedOnMessageAt: true,
            followUpAt: true,
          },
        })
      : [],
    calls.length
      ? db.salesTask.findMany({
          where: { businessId, callId: { in: calls.map(({ id }) => id) } },
          select: { callId: true, status: true },
        })
      : [],
    inquiries.length
      ? db.salesLead.findMany({
          where: { businessId, websiteInquiryId: { in: inquiries.map(({ id }) => id) } },
          select: { websiteInquiryId: true },
        })
      : [],
  ]);
  const updated = new Map(conversationUpdates.map((row) => [row.conversationId, row]));
  const trackedCalls = new Set(
    callbackTasks.filter(({ status }) => status !== 'CANCELLED').map(({ callId }) => callId),
  );
  const loggedInquiries = new Set(trackedInquiries.map(({ websiteInquiryId }) => websiteInquiryId));
  const formatItem = (item: {
    id: string;
    kind: string;
    title: string;
    at: Date;
    why: string;
    next_action: string;
    priority: number;
    [key: string]: unknown;
  }) => item;
  const items = [
    ...conversations.flatMap((conversation) => {
      const last = conversation.messages.find(
        (message) =>
          message.direction === 'INBOUND' ||
          !['SMS', 'WHATSAPP'].includes(conversation.channel) ||
          (message.providerMessageId && !message.providerMessageId.startsWith('log_')),
      );
      const work = updated.get(conversation.id);
      const newInbound =
        last?.direction === 'INBOUND' && (!work?.basedOnMessageAt || last.createdAt > work.basedOnMessageAt);
      const due = work?.followUpAt && work.followUpAt <= now && work.status !== 'RESOLVED';
      if (!due && !newInbound && (work || last?.direction !== 'INBOUND')) return [];
      if (!last) return [];
      return [
        formatItem({
          id: conversation.id,
          kind: 'conversation',
          title: conversation.contactName ?? `${conversation.channel} inquiry`,
          at: due ? work.followUpAt! : last.createdAt,
          why: due ? 'Follow-up is due.' : 'The latest customer message is awaiting a reply.',
          next_action: 'Read the conversation and prepare a reply or handoff.',
          priority: due ? 0 : 1,
          assigned_user_id: work?.assignedUserId ?? null,
        }),
      ];
    }),
    ...leads.map((row) =>
      formatItem({
        id: row.id,
        kind: 'lead',
        title: row.title,
        at: row.followUpAt!,
        why: 'Lead follow-up is due.',
        next_action: row.nextStep ?? 'Review the lead and set a next action.',
        priority: 0,
        assigned_user_id: row.assignedUserId,
      }),
    ),
    ...tasks.map((row) =>
      formatItem({
        id: row.id,
        kind: 'task',
        title: row.title,
        at: row.dueAt!,
        why: 'The task is due.',
        next_action: 'Review or complete the task.',
        priority: 0,
        assigned_user_id: row.assignedUserId,
      }),
    ),
    ...calls
      .filter((call) => !trackedCalls.has(call.id))
      .map((row) =>
        formatItem({
          id: row.id,
          kind: 'missed_call',
          title: row.displayName ?? (row.remoteNumber ? `••••${row.remoteNumber.slice(-4)}` : 'Missed call'),
          at: row.completedAt!,
          why: 'An inbound call ended unanswered with no tracked callback.',
          next_action: 'Review the call and assign a callback.',
          priority: 1,
        }),
      ),
    ...links.map((row) =>
      formatItem({
        id: row.id,
        kind: 'payment_link',
        title: row.payerName,
        at: row.createdAt,
        why: 'The payment request is still pending.',
        next_action: 'Check current payment status before following up.',
        priority: 2,
        amount_minor: row.amount,
        currency: row.currency,
      }),
    ),
    ...inquiries
      .slice(0, 100)
      .filter((row) => !loggedInquiries.has(row.id))
      .map((row) =>
        formatItem({
          id: row.id,
          kind: 'website_inquiry',
          title: row.name,
          at: row.createdAt,
          why:
            row.kind === 'BOOKING_REQUEST'
              ? 'The website received a booking request.'
              : 'The website received an inquiry.',
          next_action: 'Read the website inquiry and log a lead if follow-up is needed.',
          priority: 1,
        }),
      ),
  ].sort((a, b) => a.priority - b.priority || a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
  return {
    generated_at: now.toISOString(),
    timezone,
    items: items.slice(0, take).map(({ at, priority: _priority, ...item }) => ({
      ...item,
      at_utc: at.toISOString(),
      at_local: toOffsetIso(at, timezone),
    })),
    truncated:
      items.length > take || conversations.length === 200 || calls.length === 100 || inquiries.length === 101,
    coverage: {
      communications: communication
        ? 'Recent recorded messages and eligible inbound call events, last seven days.'
        : 'Permission required.',
      booking: scopes.includes('biz:bookings:read')
        ? 'Booking read access is available.'
        : 'Permission required.',
      payment_links: billing ? 'Recorded pending payment links.' : 'Permission required.',
      leads: customer ? 'Recorded leads with due follow-ups.' : 'Permission required.',
      tasks: customer ? 'Due tasks visible to this user.' : 'Permission required.',
      website: website ? 'Website inquiries recorded in the last seven days.' : 'Permission required.',
    },
  };
}

export const briefingTools = [
  tool(
    {
      name: 'list_follow_up_queue',
      scope: 'biz:reports:read',
      description:
        'List actionable follow-ups by urgency with reason, linked record, coverage and next action.',
    },
    z.strictObject({ limit }),
    async ({ prisma, principal }, input) => followUpQueue(prisma, principal, input.limit ?? 20),
  ),
  tool(
    {
      name: 'get_owner_briefing',
      scope: 'biz:reports:read',
      description:
        'Get the daily brief: today’s bookings, next possible slot and urgent follow-ups using accessible sources.',
    },
    z.strictObject({ limit }),
    async ({ prisma, principal }, input) => {
      const now = new Date();
      const { businessId, scopes, timezone } = principal;
      const today = localDateOf(now, timezone);
      const canReadBookings = scopes.includes('biz:bookings:read');
      const [queue, summary, availability, specialHours] = await Promise.all([
        followUpQueue(prisma, principal, input.limit ?? 10, now),
        canReadBookings ? businessSummary(prisma, businessId, timezone, now) : null,
        canReadBookings ? bookingDays(prisma, { businessId, from: today, to: today, timezone, now }) : null,
        canReadBookings
          ? prisma.businessSpecialHours.findUnique({
              where: { businessId_localDate: { businessId, localDate: today } },
              select: { windows: true, notice: true },
            })
          : null,
      ]);
      return {
        local_date: today,
        day_ends_at: startOfLocalDay(addLocalDays(today, 1), timezone).toISOString(),
        booking_summary: summary,
        next_available_slot: availability?.days[0]?.available[0] ?? null,
        available_start_times: availability?.configured
          ? (availability.days[0]?.available.length ?? 0)
          : null,
        special_hours: specialHours,
        ...queue,
      };
    },
  ),
];
