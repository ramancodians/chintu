import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { McpDomainError, type McpPrincipal } from '../mcp/contracts';
import { paymentEvidence } from '../mcp-sales';
import { readBusinessHours } from '../business';
import { specialWindows } from '../business/availability';
import { addLocalDays, isoWeekdayOf, localDateOf, localToUtc, startOfLocalDay } from '../business/time';
import { dateRange, id, localDate, tool } from './tools';

const reportPeriod = z.strictObject({ from_local_date: localDate, to_local_date_exclusive: localDate });
const maxCohort = 2500;

async function firstResponseReport(db: PrismaClient, principal: McpPrincipal, from: Date, to: Date) {
  if (
    !principal.scopes.includes('biz:communications:read') ||
    !principal.scopes.includes('biz:business:read')
  )
    return null;
  const { businessId, timezone } = principal;
  const inbound = {
    direction: 'INBOUND' as const,
    author: 'CONTACT' as const,
    createdAt: { gte: from, lt: to },
  };
  const [hours, exceptions, conversations] = await Promise.all([
    readBusinessHours(db, businessId),
    db.businessSpecialHours.findMany({
      where: { businessId, localDate: { gte: localDateOf(from, timezone), lte: localDateOf(to, timezone) } },
      select: { localDate: true, windows: true },
    }),
    db.conversation.findMany({
      where: { businessId, messages: { some: inbound } },
      select: {
        id: true,
        channel: true,
        messages: {
          where: inbound,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { createdAt: true },
          take: 1,
        },
      },
      orderBy: { id: 'asc' },
      take: 501,
    }),
  ]);
  if (!hours) return { status: 'business_hours_required' };
  if (conversations.length > 500) return { status: 'period_too_large' };
  const overrides = new Map(
    exceptions.map((entry) => [entry.localDate, specialWindows(entry.localDate, entry.windows)]),
  );
  const regular = hours.weekly_windows.map((entry) => ({
    isoWeekday: entry.iso_weekday,
    startMinute: entry.start_minute,
    endMinute: entry.end_minute,
  }));
  const responseTimes = new Map<string, { inquiries: number; minutes: number[] }>();
  for (let offset = 0; offset < conversations.length; offset += 25) {
    const matched = await Promise.all(
      conversations.slice(offset, offset + 25).map(async (conversation) => {
        const start = conversation.messages[0]!.createdAt;
        const externalChannel = conversation.channel === 'WHATSAPP' || conversation.channel === 'SMS';
        const reply = await db.message.findFirst({
          where: {
            conversationId: conversation.id,
            direction: 'OUTBOUND',
            author: { in: ['STAFF', 'AI'] },
            status: { in: ['SENT', 'DELIVERED', 'READ'] },
            sentAt: { gte: start, lt: to },
            ...(externalChannel
              ? { providerMessageId: { not: null }, NOT: { providerMessageId: { startsWith: 'log_' } } }
              : {}),
          },
          select: { sentAt: true },
          orderBy: { sentAt: 'asc' },
        });
        return { channel: conversation.channel, start, end: reply?.sentAt };
      }),
    );
    for (const { channel, start, end } of matched) {
      const accumulator = responseTimes.get(channel) ?? { inquiries: 0, minutes: [] };
      accumulator.inquiries += 1;
      if (end) {
        let milliseconds = 0;
        for (
          let day = localDateOf(start, timezone);
          day <= localDateOf(end, timezone);
          day = addLocalDays(day, 1)
        ) {
          for (const window of overrides.get(day) ??
            regular.filter((entry) => entry.isoWeekday === isoWeekdayOf(day))) {
            const opens = localToUtc(day, window.startMinute, timezone);
            const closes = localToUtc(day, window.endMinute, timezone);
            if (opens && closes)
              milliseconds += Math.max(0, Math.min(+end, +closes) - Math.max(+start, +opens));
          }
        }
        accumulator.minutes.push(milliseconds / 60_000);
      }
      responseTimes.set(channel, accumulator);
    }
  }
  return {
    status: 'recorded',
    definition:
      'First contact message per conversation and its first confirmed staff or AI reply within the period, measured in business-hours minutes.',
    by_channel: [...responseTimes].map(([channel, { inquiries, minutes }]) => {
      minutes.sort((a, b) => a - b);
      const middle = Math.floor(minutes.length / 2);
      const median = minutes.length
        ? (minutes[middle]! + minutes[Math.floor((minutes.length - 1) / 2)]!) / 2
        : null;
      return {
        channel,
        inquiries,
        replies: minutes.length,
        median_business_minutes: median === null ? null : Math.round(median * 10) / 10,
      };
    }),
  };
}

function checkCohort(size: number) {
  if (size > maxCohort)
    throw new McpDomainError(
      'INVALID_ARGUMENT',
      'This period contains too many records. Choose a shorter range.',
    );
}

export async function conversionReport(db: PrismaClient, principal: McpPrincipal, from: Date, to: Date) {
  const { businessId, scopes } = principal;
  const canReadBookings = scopes.includes('biz:bookings:read');
  const canReadBilling = scopes.includes('biz:billing:read');
  const leads = await db.salesLead.findMany({
    where: { businessId, createdAt: { gte: from, lt: to } },
    take: maxCohort + 1,
    select: { id: true, source: true, bookingId: true, stage: true },
  });
  checkCohort(leads.length);
  const bookingIds = [...new Set(leads.flatMap(({ bookingId }) => (bookingId ? [bookingId] : [])))];
  const leadIds = leads.map(({ id: leadId }) => leadId);
  const [bookings, invoicePayments, directPayments] = await Promise.all([
    canReadBookings && bookingIds.length
      ? db.booking.findMany({
          where: { businessId, id: { in: bookingIds } },
          select: { id: true, status: true },
        })
      : [],
    canReadBilling && leads.length
      ? db.salesInvoicePayment.findMany({
          where: { businessId, invoice: { businessId, leadId: { in: leadIds } } },
          select: { paymentId: true, invoice: { select: { leadId: true, currency: true } } },
          take: maxCohort + 1,
        })
      : [],
    canReadBilling && leads.length
      ? db.salesPaymentContext.findMany({
          where: { businessId, leadId: { in: leadIds } },
          select: { paymentId: true, leadId: true },
          take: maxCohort + 1,
        })
      : [],
  ]);
  checkCohort(invoicePayments.length);
  checkCohort(directPayments.length);
  const links = [
    ...directPayments.map(({ paymentId, leadId }) => ({ paymentId, leadId, currency: null })),
    ...invoicePayments.map(({ paymentId, invoice }) => ({ ...invoice, paymentId })),
  ];
  const payments = links.length
    ? await db.payment.findMany({
        where: {
          businessId,
          id: { in: [...new Set(links.map(({ paymentId }) => paymentId))] },
          status: 'PAID',
        },
        select: { id: true, provider: true, providerPaymentId: true, status: true, currency: true },
      })
    : [];
  const byId = new Map(payments.map((payment) => [payment.id, payment]));
  const paidLeads = new Set<string>();
  const providerPaidLeads = new Set<string>();
  for (const { leadId, paymentId, currency } of links) {
    const payment = byId.get(paymentId);
    if (!leadId || !payment || (currency && payment.currency !== currency)) continue;
    paidLeads.add(leadId);
    if (paymentEvidence(payment) === 'PROVIDER_CONFIRMED') providerPaidLeads.add(leadId);
  }
  const liveBookings = new Map(bookings.map((row) => [row.id, row.status]));
  const sources = new Map<
    string,
    { source: string; leads: number; booked: number; completed: number; paid: number; providerPaid: number }
  >();
  for (const lead of leads) {
    const recorded = lead.source.trim().toLowerCase();
    const source = ['', 'unknown', 'manual', 'unspecified', 'other'].includes(recorded)
      ? 'unknown'
      : recorded;
    const row = sources.get(source) ?? {
      source,
      leads: 0,
      booked: 0,
      completed: 0,
      paid: 0,
      providerPaid: 0,
    };
    const booking = lead.bookingId ? liveBookings.get(lead.bookingId) : undefined;
    row.leads += 1;
    if (booking) row.booked += 1;
    if (booking === 'COMPLETED') row.completed += 1;
    if (paidLeads.has(lead.id)) row.paid += 1;
    if (providerPaidLeads.has(lead.id)) row.providerPaid += 1;
    sources.set(source, row);
  }
  const booked = [...sources.values()].reduce((sum, row) => sum + row.booked, 0);
  return {
    total_recorded_leads: leads.length,
    leads_with_known_source: leads.length - (sources.get('unknown')?.leads ?? 0),
    lead_to_booking_rate: canReadBookings && leads.length ? booked / leads.length : null,
    by_source: [...sources.values()]
      .sort((a, b) => b.leads - a.leads || a.source.localeCompare(b.source))
      .map((row) => ({
        source: row.source,
        leads: row.leads,
        linked_bookings: canReadBookings ? row.booked : null,
        completed_bookings: canReadBookings ? row.completed : null,
        paid_leads: canReadBilling ? row.paid : null,
        provider_paid_leads: canReadBilling ? row.providerPaid : null,
      })),
    notes: [
      'Lead cohort uses creation dates. Booking and payment results reflect their current state, even if they occurred later.',
      'Bookings require a lead-to-booking link. Payments require a directly linked payment or a lead-linked invoice with an attached payment.',
      'Coverage includes recorded leads. Independent calls, messages or website inquiries without a lead are outside this count.',
    ],
  };
}

async function periodSummary(db: PrismaClient, principal: McpPrincipal, from: Date, to: Date) {
  const { businessId, scopes } = principal;
  const when = { gte: from, lt: to };
  const canReadBookings = scopes.includes('biz:bookings:read');
  const canReadBilling = scopes.includes('biz:billing:read');
  const canReadCustomers = scopes.includes('biz:customers:read');
  const [bookingStats, completedCustomers, collections, conversion, firstResponse] = await Promise.all([
    canReadBookings
      ? db.booking.groupBy({ by: ['status'], where: { businessId, startsAt: when }, _count: { _all: true } })
      : null,
    canReadBookings && canReadCustomers
      ? db.booking.findMany({
          where: { businessId, status: 'COMPLETED', startsAt: when },
          select: { customerId: true },
          distinct: ['customerId'],
          take: maxCohort + 1,
        })
      : null,
    canReadBilling
      ? db.payment.findMany({
          where: { businessId, status: 'PAID', paidAt: when },
          select: { currency: true, provider: true, providerPaymentId: true, status: true, amount: true },
          take: maxCohort + 1,
        })
      : null,
    canReadCustomers ? conversionReport(db, principal, from, to) : null,
    firstResponseReport(db, principal, from, to),
  ]);
  const completed = bookingStats?.find((row) => row.status === 'COMPLETED')?._count._all ?? 0;
  const noShows = bookingStats?.find((row) => row.status === 'NO_SHOW')?._count._all ?? 0;
  const pending =
    bookingStats
      ?.filter((row) => ['SCHEDULED', 'CONFIRMED'].includes(row.status))
      .reduce((sum, row) => sum + row._count._all, 0) ?? 0;
  if (collections) checkCohort(collections.length);
  const paid = new Map<
    string,
    {
      currency: string;
      provider_paid_minor: number;
      provider_other_paid_minor: number;
      manual_paid_minor: number;
      payments: number;
    }
  >();
  for (const row of collections ?? []) {
    const current = paid.get(row.currency) ?? {
      currency: row.currency,
      provider_paid_minor: 0,
      provider_other_paid_minor: 0,
      manual_paid_minor: 0,
      payments: 0,
    };
    const evidence = paymentEvidence(row);
    const key =
      evidence === 'PROVIDER_CONFIRMED'
        ? 'provider_paid_minor'
        : evidence === 'MANUAL_ENTRY'
          ? 'manual_paid_minor'
          : 'provider_other_paid_minor';
    current[key] += row.amount;
    current.payments += 1;
    paid.set(row.currency, current);
  }
  if (completedCustomers) checkCohort(completedCustomers.length);
  const repeated = completedCustomers?.length
    ? await db.booking.groupBy({
        by: ['customerId'],
        where: {
          businessId,
          status: 'COMPLETED',
          startsAt: { lt: to },
          customerId: { in: completedCustomers.map(({ customerId }) => customerId) },
        },
        having: { customerId: { _count: { gt: 1 } } },
      })
    : [];
  return {
    from_utc: from.toISOString(),
    to_utc_exclusive: to.toISOString(),
    bookings_by_status: bookingStats?.map((row) => ({ status: row.status, count: row._count._all })) ?? null,
    no_show_rate: completed + noShows ? noShows / (completed + noShows) : null,
    bookings_without_recorded_outcome: bookingStats ? pending : null,
    repeat_customers: completedCustomers ? repeated.length : null,
    collected: collections ? [...paid.values()].sort((a, b) => a.currency.localeCompare(b.currency)) : null,
    conversion,
    first_response: firstResponse,
  };
}

export const reportTools = [
  tool(
    {
      name: 'get_conversion_report',
      scope: 'biz:reports:read',
      requiredScopes: ['biz:customers:read'],
      description:
        'Compare recorded lead sources through booking, completion and payment. Show unknown sources and linkage coverage.',
    },
    reportPeriod,
    async ({ prisma, principal }, input) => {
      const range = dateRange(input.from_local_date, input.to_local_date_exclusive, principal.timezone, 93);
      return {
        ...input,
        timezone: principal.timezone,
        ...(await conversionReport(prisma, principal, range.from, range.to)),
      };
    },
  ),
  tool(
    {
      name: 'get_weekly_growth_report',
      scope: 'biz:reports:read',
      description:
        'Compare two seven-day local periods across accessible lead, booking, repeat visit and payment records.',
    },
    z.strictObject({ end_local_date_exclusive: localDate.optional() }),
    async ({ prisma, principal }, input) => {
      const endDate = input.end_local_date_exclusive ?? localDateOf(new Date(), principal.timezone);
      const end = startOfLocalDay(endDate, principal.timezone);
      const weekStart = startOfLocalDay(addLocalDays(endDate, -7), principal.timezone);
      const priorStart = startOfLocalDay(addLocalDays(endDate, -14), principal.timezone);
      const [current, previous] = await Promise.all([
        periodSummary(prisma, principal, weekStart, end),
        periodSummary(prisma, principal, priorStart, weekStart),
      ]);
      const currentConversion = current.conversion;
      const focus =
        currentConversion &&
        currentConversion.total_recorded_leads > 0 &&
        currentConversion.lead_to_booking_rate !== null
          ? {
              leads_without_linked_bookings:
                currentConversion.total_recorded_leads -
                currentConversion.by_source.reduce((sum, row) => sum + (row.linked_bookings ?? 0), 0),
            }
          : null;
      return { timezone: principal.timezone, current, previous, follow_up: focus };
    },
  ),
];

export const campaignResultsTool = tool(
  {
    name: 'get_campaign_results',
    scope: 'biz:reports:read',
    requiredScopes: ['biz:communications:read'],
    description:
      'Check an outbound campaign’s real send outcomes and form submissions with a matching campaign identifier.',
  },
  z.strictObject({ campaign_id: id }),
  async ({ prisma, principal }, { campaign_id }) => {
    const { businessId } = principal;
    const campaign = await prisma.communicationCampaign.findFirst({
      where: { id: campaign_id, businessId },
      select: { id: true, channel: true, stage: true, createdAt: true },
    });
    if (!campaign) throw new McpDomainError('NOT_FOUND', 'Campaign not found in this business.');
    const inquiryWhere = { businessId, campaign: campaign.id, createdAt: { gte: campaign.createdAt } };
    const canReadWebsite = principal.scopes.includes('biz:website:read');
    const [results, inquiries] = await Promise.all([
      prisma.communicationCampaignRecipient.groupBy({
        by: ['status'],
        where: { businessId, campaignId: campaign.id },
        _count: { _all: true },
      }),
      canReadWebsite ? prisma.websiteInquiry.count({ where: inquiryWhere }) : null,
    ]);
    let attributedBookings: number | null = null;
    if (
      inquiries !== null &&
      inquiries <= maxCohort &&
      principal.scopes.includes('biz:bookings:read') &&
      principal.scopes.includes('biz:customers:read')
    ) {
      const tagged = await prisma.websiteInquiry.findMany({
        where: inquiryWhere,
        select: { id: true },
        take: maxCohort + 1,
      });
      if (tagged.length <= maxCohort) {
        const leads = await prisma.salesLead.findMany({
          where: {
            businessId,
            bookingId: { not: null },
            websiteInquiryId: { in: tagged.map(({ id: inquiryId }) => inquiryId) },
          },
          select: { bookingId: true },
        });
        attributedBookings = await prisma.booking.count({
          where: { businessId, id: { in: leads.flatMap(({ bookingId }) => (bookingId ? [bookingId] : [])) } },
        });
      }
    }
    return {
      campaign,
      recipient_outcomes: results.map((row) => ({ status: row.status, count: row._count._all })),
      tagged_website_inquiries: inquiries,
      attributed_bookings: attributedBookings,
      attribution:
        'Website counts use the submitted campaign tag. Booking attribution requires an explicit lead linked to that inquiry and booking.',
    };
  },
);
