import { z } from 'zod';
import type { McpDb, McpModuleContribution } from '../mcp/contracts';
import { McpDomainError } from '../mcp/contracts';
import { getBooking, getCustomer, lockBusiness, resolveBusinessTimezone } from '../business';
import {
  computeDayAvailability,
  scheduleAllows,
  validateWeeklyWindows,
  type WeeklyWindow,
} from '../business/availability';
import { addLocalDays, assertExplicitIanaTimezone, localDateOf, toOffsetIso } from '../business/time';
import {
  checkRevision,
  dateRange,
  id,
  idempotencyKey,
  instant,
  limit,
  localDate,
  operation,
  revision,
  tool,
} from './tools';

const label = z.string().trim().min(1).max(160);
const address = z.string().trim().min(1).max(400).nullable().optional();
const windowSchema = z.strictObject({
  iso_weekday: z.number().int().min(1).max(7),
  start_minute: z.number().int().min(0).max(1439),
  end_minute: z.number().int().min(1).max(1440),
});
const resourceSchema = z.strictObject({ id, name: label });
const locationInput = z.strictObject({
  location_id: id.optional(),
  name: label,
  timezone: label,
  address,
  weekly_hours: z.array(windowSchema).max(56),
  resources: z.array(resourceSchema).max(50),
});
const assignmentInput = z.strictObject({
  title: label,
  customer_id: id,
  booking_id: id.optional(),
  location_id: id.optional(),
  resource_id: id.optional(),
  staff_id: id.optional(),
  address,
  start_at: instant,
  end_at: instant,
});
const jobStatuses = ['ASSIGNED', 'EN_ROUTE', 'ON_SITE', 'COMPLETED', 'CANCELLED'] as const;
const jobStatusInput = z.strictObject({ job_id: id, status: z.enum(jobStatuses) });
const locationScopes = ['biz:business:write', 'biz:business:read'] as const;
const jobScopes = ['biz:bookings:write', 'biz:bookings:read', 'biz:customers:read'] as const;
const active = ['ASSIGNED', 'EN_ROUTE', 'ON_SITE'];

const toWindows = (rows: z.output<typeof windowSchema>[]): WeeklyWindow[] =>
  rows.length
    ? validateWeeklyWindows(
        rows.map((row) => ({
          isoWeekday: row.iso_weekday,
          startMinute: row.start_minute,
          endMinute: row.end_minute,
        })),
      )
    : [];

async function getLocation(db: McpDb, businessId: string, locationId: string) {
  const location = await db.ownerLocation.findFirst({ where: { businessId, id: locationId } });
  if (!location) throw new McpDomainError('NOT_FOUND', 'Location not found in this business.');
  return location;
}

async function checkLocationSchedule(db: McpDb, businessId: string, input: z.output<typeof locationInput>) {
  assertExplicitIanaTimezone(input.timezone);
  const windows = toWindows(input.weekly_hours);
  const resources = new Set(input.resources.map((resource) => resource.id));
  if (resources.size !== input.resources.length)
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose distinct resource identifiers.');
  if (!input.location_id) return;
  const now = new Date();
  const [jobs, classes] = await Promise.all([
    db.ownerFieldJob.findMany({
      where: { businessId, locationId: input.location_id, status: { in: active }, startsAt: { gte: now } },
      select: { resourceId: true, startsAt: true, endsAt: true },
    }),
    db.ownerClass.findMany({
      where: { businessId, locationId: input.location_id, startsAt: { gte: now } },
      select: { startsAt: true, endsAt: true },
    }),
  ]);
  const hours = { windows, leave: [], bufferMinutes: 0 };
  if (
    jobs.some((job) => job.resourceId && !resources.has(job.resourceId)) ||
    [...jobs, ...classes].some(
      (entry) => !scheduleAllows(hours, input.timezone, entry.startsAt, entry.endsAt),
    )
  )
    throw new McpDomainError(
      'SCHEDULE_CONFLICT',
      'This change conflicts with a future job, resource assignment or class.',
    );
}

async function validateAssignment(db: McpDb, businessId: string, input: z.output<typeof assignmentInput>) {
  const start = new Date(input.start_at);
  const end = new Date(input.end_at);
  if (end <= start || end.getTime() - start.getTime() > 24 * 3600_000 || start <= new Date())
    throw new McpDomainError('INVALID_ARGUMENT', 'Choose a future job of up to 24 hours.');
  if (input.resource_id && !input.location_id)
    throw new McpDomainError('INVALID_ARGUMENT', 'Select a location for the resource.');
  const [customer, booking, staff, location] = await Promise.all([
    getCustomer(db, businessId, input.customer_id),
    input.booking_id ? getBooking(db, businessId, input.booking_id) : null,
    input.staff_id
      ? db.staff.findFirst({
          where: { businessId, id: input.staff_id, active: true },
          select: { name: true, bufferMinutes: true, hasCustomSchedule: true, weeklySchedule: true },
        })
      : null,
    input.location_id ? getLocation(db, businessId, input.location_id) : null,
  ]);
  if (customer.status !== 'ACTIVE') throw new McpDomainError('INVALID_STATE', 'Choose an active customer.');
  if (input.staff_id && !staff)
    throw new McpDomainError('NOT_FOUND', 'Staff member not found in this business.');
  const bufferMinutes = staff?.bufferMinutes ?? 0;
  const bufferedEnd = new Date(end.getTime() + bufferMinutes * 60_000);
  const bufferedStart = new Date(start.getTime() - bufferMinutes * 60_000);
  if (
    staff?.hasCustomSchedule &&
    !scheduleAllows(
      { windows: staff.weeklySchedule, leave: [], bufferMinutes },
      await resolveBusinessTimezone(db, businessId),
      start,
      end,
    )
  )
    throw new McpDomainError(
      'SCHEDULE_CONFLICT',
      'The job or its buffer falls outside the staff member’s shift.',
    );
  if (
    booking &&
    (booking.customerId !== customer.id ||
      !['SCHEDULED', 'CONFIRMED'].includes(booking.status) ||
      +booking.startsAt !== +start ||
      +booking.endsAt !== +end ||
      (booking.staffId && booking.staffId !== input.staff_id))
  )
    throw new McpDomainError(
      'INVALID_STATE',
      'The job must match the active booking’s customer, time and assigned staff.',
    );
  const resource = location
    ? z
        .array(resourceSchema)
        .parse(location.resources)
        .find((row) => row.id === input.resource_id)
    : null;
  if (input.resource_id && !resource)
    throw new McpDomainError('NOT_FOUND', 'Resource not found at this location.');
  if (
    location &&
    !scheduleAllows(
      { windows: toWindows(z.array(windowSchema).parse(location.weeklyHours)), leave: [], bufferMinutes: 0 },
      location.timezone,
      start,
      end,
    )
  )
    throw new McpDomainError('SCHEDULE_CONFLICT', 'The job falls outside the location’s hours.');
  const existing = input.booking_id
    ? await db.ownerFieldJob.findFirst({
        where: { businessId, bookingId: input.booking_id },
        select: { id: true, status: true, updatedAt: true },
      })
    : null;
  if (existing && existing.status !== 'CANCELLED')
    throw new McpDomainError('CONFLICT', 'This booking already has a dispatch job.');
  if (input.staff_id || input.resource_id) {
    const overlap = await db.ownerFieldJob.findFirst({
      where: {
        businessId,
        status: { in: active },
        OR: [
          ...(input.staff_id
            ? [{ staffId: input.staff_id, startsAt: { lt: bufferedEnd }, endsAt: { gt: bufferedStart } }]
            : []),
          ...(input.resource_id
            ? [
                {
                  locationId: input.location_id,
                  resourceId: input.resource_id,
                  startsAt: { lt: end },
                  endsAt: { gt: start },
                },
              ]
            : []),
        ],
      },
      select: { id: true },
    });
    if (overlap)
      throw new McpDomainError(
        'SCHEDULE_CONFLICT',
        'A dispatch job already uses the staff member or resource at this time.',
      );
    if (
      input.staff_id &&
      (await db.booking.findFirst({
        where: {
          businessId,
          staffId: input.staff_id,
          ...(input.booking_id ? { id: { not: input.booking_id } } : {}),
          status: { in: ['SCHEDULED', 'CONFIRMED'] },
          startsAt: { lt: bufferedEnd },
          endsAt: { gt: bufferedStart },
        },
        select: { id: true },
      }))
    )
      throw new McpDomainError('SCHEDULE_CONFLICT', 'The staff member has an existing booking at this time.');
    if (
      input.staff_id &&
      (await db.staffLeave.findFirst({
        where: {
          staffId: input.staff_id,
          staff: { businessId },
          startsAt: { lt: bufferedEnd },
          endsAt: { gt: start },
        },
        select: { id: true },
      }))
    )
      throw new McpDomainError('SCHEDULE_CONFLICT', 'The staff member is on leave at this time.');
  }
  return {
    start,
    end,
    customer: customer.name,
    staff: staff?.name,
    location: location?.name,
    resource: resource?.name,
    existing,
  };
}

async function getJob(db: McpDb, businessId: string, jobId: string) {
  const job = await db.ownerFieldJob.findFirst({ where: { id: jobId, businessId } });
  if (!job) throw new McpDomainError('NOT_FOUND', 'Dispatch job not found in this business.');
  return job;
}

function checkJobTransition(from: string, to: string) {
  if (from === to) return;
  if (
    !active.includes(from) ||
    (to !== 'CANCELLED' &&
      jobStatuses.indexOf(to as (typeof jobStatuses)[number]) <=
        jobStatuses.indexOf(from as (typeof jobStatuses)[number]))
  )
    throw new McpDomainError(
      'INVALID_STATE',
      'Dispatch jobs can progress toward completion or be cancelled while active.',
    );
}

export const fieldOperationsMcp: McpModuleContribution = {
  mcpTools: [
    tool(
      {
        name: 'list_locations',
        scope: 'biz:business:read',
        description: 'List configured dispatch locations and their resources and timezone.',
      },
      z.strictObject({ after_id: id.optional(), limit }),
      async ({ prisma, principal }, input) => {
        const rows = await prisma.ownerLocation.findMany({
          where: {
            businessId: principal.businessId,
            ...(input.after_id ? { id: { gt: input.after_id } } : {}),
          },
          orderBy: { id: 'asc' },
          take: (input.limit ?? 30) + 1,
        });
        const locations = rows.slice(0, input.limit ?? 30);
        return { locations, next_after_id: rows.length > locations.length ? locations.at(-1)?.id : null };
      },
    ),
    tool(
      {
        name: 'get_location_briefing',
        scope: 'biz:reports:read',
        requiredScopes: ['biz:bookings:read', 'biz:business:read'],
        description: 'Get the day’s dispatch jobs and class counts for a configured location.',
      },
      z.strictObject({ location_id: id, local_date: localDate.optional() }),
      async ({ prisma, principal }, input) => {
        const location = await getLocation(prisma, principal.businessId, input.location_id);
        const date = input.local_date ?? localDateOf(new Date(), location.timezone);
        const { from, to } = dateRange(date, addLocalDays(date, 1), location.timezone, 1);
        const base = {
          businessId: principal.businessId,
          locationId: location.id,
          startsAt: { lt: to },
          endsAt: { gt: from },
        };
        const [jobs, classes] = await Promise.all([
          prisma.ownerFieldJob.findMany({
            where: base,
            orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
            take: 51,
          }),
          prisma.ownerClass.findMany({
            where: base,
            select: {
              id: true,
              name: true,
              startsAt: true,
              capacity: true,
              _count: { select: { attendees: true } },
            },
            take: 51,
            orderBy: { startsAt: 'asc' },
          }),
        ]);
        const canReadCustomers = principal.scopes.includes('biz:customers:read');
        return {
          local_date: date,
          location,
          jobs: jobs.slice(0, 50).map((job) =>
            canReadCustomers
              ? job
              : {
                  id: job.id,
                  startsAt: job.startsAt,
                  endsAt: job.endsAt,
                  status: job.status,
                  resourceId: job.resourceId,
                },
          ),
          classes: classes.slice(0, 50),
          truncated: jobs.length === 51 || classes.length === 51,
        };
      },
    ),
    tool(
      {
        name: 'prepare_location_schedule',
        scope: locationScopes[0],
        requiredScopes: [locationScopes[1]],
        ownerOnly: true,
        description:
          'Preview a new dispatch location or changes to location hours, timezone and resource identifiers.',
      },
      locationInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...changes } = input;
        const { prisma, principal } = context;
        const current = input.location_id
          ? await getLocation(prisma, principal.businessId, input.location_id)
          : null;
        await checkLocationSchedule(prisma, principal.businessId, input);
        return context.prepareOperation({
          action: 'OWNER_LOCATION_SCHEDULE',
          command: { ...changes, expected: current?.updatedAt.toISOString() ?? null },
          preview: {
            before: current,
            proposed: changes,
            calendar:
              'Dispatch resources and classes. The standard booking calendar uses business-wide capacity.',
          },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
    tool(
      {
        name: 'list_resource_availability',
        scope: 'biz:bookings:read',
        requiredScopes: ['biz:business:read'],
        description:
          'Find open dispatch times for one resource based on the location hours and active dispatch jobs.',
      },
      z.strictObject({
        location_id: id,
        resource_id: id,
        from_local_date: localDate,
        to_local_date: localDate,
        duration_minutes: z.number().int().min(5).max(480).default(30),
      }),
      async ({ prisma, principal }, input) => {
        const location = await getLocation(prisma, principal.businessId, input.location_id);
        const resource = z
          .array(resourceSchema)
          .parse(location.resources)
          .find((row) => row.id === input.resource_id);
        if (!resource) throw new McpDomainError('NOT_FOUND', 'Resource not found at this location.');
        const { from, to } = dateRange(
          input.from_local_date,
          addLocalDays(input.to_local_date, 1),
          location.timezone,
          14,
        );
        const rows = await prisma.ownerFieldJob.findMany({
          where: {
            businessId: principal.businessId,
            locationId: location.id,
            resourceId: resource.id,
            status: { in: active },
            startsAt: { lt: to },
            endsAt: { gt: from },
          },
          select: { startsAt: true, endsAt: true },
        });
        const windows = toWindows(z.array(windowSchema).parse(location.weeklyHours));
        const days = computeDayAvailability({
          businessTimezone: location.timezone,
          requesterTimezone: location.timezone,
          fromLocalDate: input.from_local_date,
          toLocalDate: input.to_local_date,
          durationMinutes: input.duration_minutes,
          slotIntervalMinutes: 30,
          bookingLeadMinutes: 0,
          bookingHorizonDays: 365,
          windows,
          occupied: rows.map((row) => ({ startAtUtc: row.startsAt, endAtUtc: row.endsAt })),
          now: new Date(),
        });
        return {
          location: location.name,
          resource,
          timezone: location.timezone,
          days: days.map((day) => ({
            date: day.date,
            available_count: day.available.length,
            times_local: day.available
              .slice(0, 48)
              .map((slot) => toOffsetIso(slot.startAtUtc, location.timezone)),
          })),
        };
      },
    ),
    tool(
      {
        name: 'list_jobs',
        scope: 'biz:bookings:read',
        requiredScopes: ['biz:customers:read'],
        description: 'List recorded dispatch jobs by state and location.',
      },
      z.strictObject({
        status: z.enum(jobStatuses).optional(),
        location_id: id.optional(),
        after_id: id.optional(),
        limit,
      }),
      async ({ prisma, principal }, input) => {
        const take = input.limit ?? 25;
        const rows = await prisma.ownerFieldJob.findMany({
          where: {
            businessId: principal.businessId,
            status: input.status,
            locationId: input.location_id,
            ...(input.after_id ? { id: { gt: input.after_id } } : {}),
          },
          orderBy: { id: 'asc' },
          take: take + 1,
        });
        return { jobs: rows.slice(0, take), next_after_id: rows.length > take ? rows[take - 1]?.id : null };
      },
    ),
    tool(
      {
        name: 'prepare_job_assignment',
        scope: jobScopes[0],
        requiredScopes: [jobScopes[1], jobScopes[2]],
        description: 'Preview a dispatch assignment with verified customer, schedule, staff and resource.',
      },
      assignmentInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const { idempotency_key, ...assignment } = input;
        const verified = await validateAssignment(context.prisma, context.principal.businessId, assignment);
        return context.prepareOperation({
          action: 'OWNER_JOB_ASSIGNMENT',
          command: { ...assignment, expected: verified.existing?.updatedAt.toISOString() ?? null },
          preview: { ...assignment, ...verified },
          idempotencyKey: idempotency_key,
        });
      },
      { write: true },
    ),
    tool(
      {
        name: 'prepare_job_status',
        scope: jobScopes[0],
        requiredScopes: [jobScopes[1]],
        description: 'Preview a dispatch job moving to en route, on site, completed or cancelled.',
      },
      jobStatusInput.extend({ idempotency_key: idempotencyKey }),
      async (context, input) => {
        const job = await getJob(context.prisma, context.principal.businessId, input.job_id);
        checkJobTransition(job.status, input.status);
        return context.prepareOperation({
          action: 'OWNER_JOB_STATUS',
          command: { job_id: job.id, status: input.status, expected: job.updatedAt.toISOString() },
          preview: { job: job.title, previous_status: job.status, new_status: input.status },
          idempotencyKey: input.idempotency_key,
        });
      },
      { write: true },
    ),
  ],
  mcpOperations: [
    operation(
      'OWNER_LOCATION_SCHEDULE',
      locationScopes,
      locationInput.extend({ expected: revision.nullable() }),
      async (tx, principal, input) => {
        await lockBusiness(tx, principal.businessId);
        const current = input.location_id
          ? await getLocation(tx, principal.businessId, input.location_id)
          : null;
        checkRevision(current?.updatedAt, input.expected);
        await checkLocationSchedule(tx, principal.businessId, input);
        const data = {
          name: input.name,
          timezone: input.timezone,
          address: input.address,
          weeklyHours: input.weekly_hours,
          resources: input.resources,
        };
        const row = current
          ? await tx.ownerLocation.update({ where: { id: current.id }, data })
          : await tx.ownerLocation.create({ data: { ...data, businessId: principal.businessId } });
        return { location: row };
      },
      true,
    ),
    operation(
      'OWNER_JOB_ASSIGNMENT',
      jobScopes,
      assignmentInput.extend({ expected: revision.nullable() }),
      async (tx, principal, input) => {
        await lockBusiness(tx, principal.businessId);
        const { start, end, existing } = await validateAssignment(tx, principal.businessId, input);
        checkRevision(existing?.updatedAt, input.expected);
        const data = {
          title: input.title,
          customerId: input.customer_id,
          bookingId: input.booking_id,
          staffId: input.staff_id ?? null,
          locationId: input.location_id ?? null,
          resourceId: input.resource_id ?? null,
          startsAt: start,
          endsAt: end,
          address: input.address ?? null,
          status: 'ASSIGNED',
        };
        const job = existing
          ? await tx.ownerFieldJob.update({ where: { id: existing.id }, data })
          : await tx.ownerFieldJob.create({ data: { ...data, businessId: principal.businessId } });
        return { job };
      },
    ),
    operation(
      'OWNER_JOB_STATUS',
      ['biz:bookings:write', 'biz:bookings:read'],
      jobStatusInput.extend({ expected: revision }),
      async (tx, principal, input) => {
        const job = await getJob(tx, principal.businessId, input.job_id);
        checkRevision(job.updatedAt, input.expected);
        checkJobTransition(job.status, input.status);
        const updated = await tx.ownerFieldJob.update({
          where: { id: job.id },
          data: { status: input.status },
        });
        return { job: updated };
      },
    ),
  ],
};
