/**
 * Aggregates. `operationalReport` ports D10 modules/mcp/domain-operations-read.ts (get_operational_report).
 * `businessSummary` replaces D10's cached hourly AI summary (modules/business-summary) with a live, model-free
 * snapshot of today in the business timezone.
 */
import { listBookings, presentBooking } from './bookings';
import { BusinessError, type BusinessDb } from './errors';
import { ACTIVE_STATUSES, readBusinessHours } from './hours';
import { addLocalDays, localDateOf, startOfLocalDay, toOffsetIso } from './time';

export async function operationalReport(db: BusinessDb, businessId: string, from: Date, to: Date) {
  if (to <= from || to.getTime() - from.getTime() > 366 * 86_400_000)
    throw new BusinessError('INVALID_ARGUMENT', 'Choose a positive range of at most 366 days.');
  const [bookings, registered] = await Promise.all([
    db.booking.groupBy({
      by: ['status'],
      where: { businessId, startsAt: { gte: from, lt: to } },
      _count: { _all: true },
      orderBy: { status: 'asc' },
    }),
    db.customer.count({ where: { businessId, createdAt: { gte: from, lt: to } } }),
  ]);
  return {
    bookings_by_status: bookings.map((row) => ({ status: row.status, count: row._count._all })),
    registered_customers: registered,
    definitions: {
      bookings: 'Scheduled start falls inside UTC range; status reflects current state.',
      registered_customers: 'Customer record creation falls inside UTC range.',
    },
  };
}

export async function businessSummary(
  db: BusinessDb,
  businessId: string,
  timezone: string,
  now = new Date(),
) {
  const today = localDateOf(now, timezone);
  const dayStart = startOfLocalDay(today, timezone);
  const dayEnd = startOfLocalDay(addLocalDays(today, 1), timezone);
  const [hours, staff, report, upcoming, totalCustomers, services] = await Promise.all([
    readBusinessHours(db, businessId),
    db.staff.count({ where: { businessId, active: true } }),
    operationalReport(db, businessId, dayStart, dayEnd),
    listBookings(db, businessId, { from: now, to: dayEnd, status: [...ACTIVE_STATUSES], limit: 10 }),
    db.customer.count({ where: { businessId, status: 'ACTIVE' } }),
    db.service.count({ where: { businessId, active: true } }),
  ]);
  const upcomingActive = upcoming.rows;
  const actionItems: string[] = [];
  if (!hours) actionItems.push('Configure business hours (prepare_business_hours) before taking bookings.');
  else if (!hours.weekly_windows.length)
    actionItems.push('Business hours have no weekly windows; booking is closed.');
  if (!staff) actionItems.push('Add a staff member (prepare_staff_creation).');
  if (!services) actionItems.push('Add a service (prepare_service_creation).');
  const unconfirmed = upcomingActive.filter((row) => row.status === 'SCHEDULED').length;
  if (unconfirmed) actionItems.push(`${unconfirmed} upcoming booking(s) today are not yet confirmed.`);
  return {
    timezone,
    local_date: today,
    generated_at_utc: now.toISOString(),
    generated_at_local: toOffsetIso(now, timezone),
    window: { from_utc: dayStart.toISOString(), to_utc: dayEnd.toISOString() },
    counts: {
      bookings_by_status: report.bookings_by_status,
      new_customers_today: report.registered_customers,
      active_customers: totalCustomers,
      active_staff: staff,
      active_services: services,
    },
    upcoming_today: upcomingActive.map((row) => {
      const view = presentBooking(row, timezone);
      return {
        id: view.id,
        customer_name: view.customer_name,
        staff_name: view.staff_name,
        status: view.status,
        start_at_utc: view.start_at_utc,
        start_at_local: view.start_at_local,
      };
    }),
    upcoming_truncated: upcoming.hasMore,
    action_items: actionItems,
    freshness: 'live',
  };
}
