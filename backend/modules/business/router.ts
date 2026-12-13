/**
 * REST API for the business domain, mounted at /api/business. Port of D10 routes/patients.ts, routes/doctors.ts,
 * routes/appointments.ts and the hours settings route (D10), plus services, profile and onboarding, scoped to the caller's primary business
 * (User.businessId). Setup writes (hours, staff, schedules) are owner-only, as in D10.
 */
import { Router } from 'express';
import { selectedWorkspace } from '../../middleware/selected-workspace';
import type { NextFunction, Request, Response } from 'express';
import { z, ZodError } from 'zod';
import type { PrismaClient } from '../../lib/prisma';
import { INDUSTRIES } from '../../../shared/industries';
import { requireUserAuth, type UserAuthedRequest } from '../../middleware/user-auth';
import {
  BOOKING_STATUSES,
  createBookingInTx,
  getBooking,
  listBookings,
  presentBooking,
  rescheduleBookingInTx,
  setBookingStatusInTx,
} from './bookings';
import { bookingCursor, decodeBookingCursor, decodeIdCursor, idCursor } from './cursor';
import {
  createStaff,
  exactCandidates,
  findStaffDuplicates,
  getStaff,
  listStaff,
  presentStaff,
  presentSchedule,
  updateStaff,
  writeStaffSchedule,
} from './staff';
import { BusinessError } from './errors';
import { readBusinessHours, resolveBusinessTimezone, writeBusinessHours } from './hours';
import {
  createCustomer,
  deleteCustomer,
  findCustomerDuplicates,
  getCustomer,
  presentDuplicate,
  presentCustomer,
  searchCustomers,
  updateCustomer,
} from './customers';
import { getBusinessProfile, onboardBusiness } from './onboarding';
import {
  createService,
  deactivateService,
  getService,
  listServices,
  presentService,
  updateService,
} from './services';
import { bookingDays } from './slots';

const id = z.string().min(1).max(200);
const text = (max: number) => z.string().trim().max(max).nullable().optional();
const windowSchema = z
  .object({
    isoWeekday: z.number().int().min(1).max(7),
    startMinute: z.number().int().min(0).max(1439),
    endMinute: z.number().int().min(1).max(1440),
  })
  .strict();
const hoursBody = z
  .object({
    timezone: z.string().min(1).max(100),
    slotDurationMinutes: z.number().int().min(5).max(480),
    bookingLeadMinutes: z.number().int().min(0).max(525600).default(60),
    bookingHorizonDays: z.number().int().min(1).max(730).default(90),
    weeklyWindows: z.array(windowSchema).max(28),
  })
  .strict();
const staffBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    title: text(200),
    email: z.email().nullable().optional(),
    phone: text(60),
  })
  .strict();
const scheduleBody = z
  .object({
    expectedVersion: z.number().int().min(0),
    /** null = follow business hours. */
    weeklyWindows: z.array(windowSchema).max(28).nullable(),
    leave: z
      .array(
        z
          .object({
            startAtUtc: z.iso.datetime({ offset: true }),
            endAtUtc: z.iso.datetime({ offset: true }),
            reason: text(500),
          })
          .strict(),
      )
      .max(100)
      .default([]),
    bufferMinutes: z.number().int().min(0).max(120).default(0),
  })
  .strict();
const customerBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    phone: text(60),
    email: z.email().nullable().optional(),
    dateOfBirth: z.iso.date().nullable().optional(),
    gender: z.enum(['MALE', 'FEMALE', 'OTHER']).nullable().optional(),
    notes: text(5000),
  })
  .strict();
const serviceBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: text(2000),
    durationMinutes: z.number().int().min(5).max(480),
    priceAmount: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    currency: z
      .string()
      .regex(/^[A-Za-z]{3}$/)
      .transform((value) => value.toUpperCase())
      .optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
const onboardingBody = z
  .object({
    createOnly: z.literal(true).optional(),
    name: z.string().trim().min(1).max(200),
    industry: z.enum(INDUSTRIES.map((t) => t.id) as [string, ...string[]]),
    phone: text(60),
    address: text(500),
    placeId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,512}$/)
      .nullable()
      .optional(),
    website: z
      .url({ protocol: /^https?$/ })
      .max(500)
      .nullable()
      .optional(),
    email: z.email().max(320).nullable().optional(),
    timezone: z.string().min(1).max(100).optional(),
    hours: z.array(windowSchema).max(28).optional(),
    services: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(200),
            durationMinutes: z.number().int().min(5).max(480),
            priceAmount: z.number().int().min(0).max(1_000_000_000).optional(),
            description: z.string().trim().max(2000).optional(),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    publishWebsite: z.boolean().optional(),
  })
  .strict();
const listQuery = {
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
};
const bookingStatus = z.enum(BOOKING_STATUSES);
const datetime = z.iso.datetime({ offset: true });

type IdRequest = Request<{ id: string }>;

function handle<R extends Request>(fn: (req: R, res: Response) => Promise<void>) {
  return async (req: R, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof BusinessError) {
        res.status(error.status).json({ error: error.message, code: error.code, ...(error.details ?? {}) });
        return;
      }
      if (error instanceof ZodError) {
        res.status(400).json({ error: 'Invalid request', issues: error.issues });
        return;
      }
      next(error);
    }
  };
}

export interface BusinessRouterOptions {
  /** After onboarding succeeds (business created/updated). Fire-and-forget; errors are logged. */
  onOnboarded?: (event: {
    userId: string;
    businessId: string;
    placeId: string | null;
  }) => Promise<void> | void;
}

/** Mounted at /api/business. */
export function createBusinessRouter(
  prisma: PrismaClient,
  jwtSecret: string,
  options: BusinessRouterOptions = {},
): Router {
  const router = Router();
  router.use(requireUserAuth(jwtSecret));

  async function context(req: Request, options: { owner?: boolean } = {}) {
    const userId = (req as UserAuthedRequest).userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { businessId: true, business: { select: { userId: true } } },
    });
    if (!user?.businessId) throw new BusinessError('FORBIDDEN', 'Create your business first.');
    const isOwner = user.business?.userId === userId;
    if (options.owner && !isOwner)
      throw new BusinessError('FORBIDDEN', 'Only the business owner can change business setup.');
    return { userId, businessId: user.businessId, actor: `user:${userId}`, isOwner };
  }

  // ---- profile & onboarding (work before a business exists) ---------------------------------------
  router.get(
    '/profile',
    handle(async (req, res) => {
      const profile = await getBusinessProfile(prisma, (req as UserAuthedRequest).userId);
      if (selectedWorkspace(req, res, profile.business?.id)) res.json(profile);
    }),
  );

  router.post(
    '/onboarding',
    handle(async (req, res) => {
      const body = onboardingBody.parse(req.body);
      const userId = (req as UserAuthedRequest).userId;
      const result = await onboardBusiness(prisma, userId, body);
      const businessId = result.profile.business?.id;
      if (businessId && options.onOnboarded)
        void Promise.resolve()
          .then(() => options.onOnboarded!({ userId, businessId, placeId: body.placeId ?? null }))
          .catch((error) => console.error('[business] onboarded hook failed', error));
      res.json(result);
    }),
  );

  // ---- services ------------------------------------------------------------------------------------
  router.get(
    '/services',
    handle(async (req, res) => {
      const query = z.object({ includeInactive: z.enum(['true', 'false']).optional() }).parse(req.query);
      const ctx = await context(req);
      const rows = await listServices(prisma, ctx.businessId, {
        includeInactive: query.includeInactive === 'true',
      });
      res.json({ services: rows.map(presentService) });
    }),
  );

  router.post(
    '/services',
    handle(async (req, res) => {
      const body = serviceBody.parse(req.body);
      const ctx = await context(req, { owner: true });
      res.status(201).json({ service: presentService(await createService(prisma, ctx.businessId, body)) });
    }),
  );

  router.get(
    '/services/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req);
      res.json({ service: presentService(await getService(prisma, ctx.businessId, req.params.id)) });
    }),
  );

  router.put(
    '/services/:id',
    handle(async (req: IdRequest, res) => {
      const body = serviceBody.partial().extend({ active: z.boolean().optional() }).strict().parse(req.body);
      const ctx = await context(req, { owner: true });
      res.json({
        service: presentService(await updateService(prisma, ctx.businessId, req.params.id, body)),
      });
    }),
  );

  /** Soft delete (active=false); bookings keep their service. */
  router.delete(
    '/services/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req, { owner: true });
      await deactivateService(prisma, ctx.businessId, req.params.id);
      res.json({ success: true });
    }),
  );

  // ---- setup & hours -------------------------------------------------------------------------------
  router.get(
    '/setup',
    handle(async (req, res) => {
      const ctx = await context(req);
      const [hours, timezone, staff] = await Promise.all([
        readBusinessHours(prisma, ctx.businessId),
        resolveBusinessTimezone(prisma, ctx.businessId),
        listStaff(prisma, ctx.businessId, { includeInactive: true, withSchedule: true, limit: 200 }),
      ]);
      res.json({
        timezone,
        hours,
        staff: staff.rows.map((row) => presentStaff(row)),
        isOwner: ctx.isOwner,
      });
    }),
  );

  router.get(
    '/hours',
    handle(async (req, res) => {
      const ctx = await context(req);
      res.json({
        hours: await readBusinessHours(prisma, ctx.businessId),
        timezone: await resolveBusinessTimezone(prisma, ctx.businessId),
      });
    }),
  );

  router.put(
    '/hours',
    handle(async (req, res) => {
      const body = hoursBody.parse(req.body);
      const ctx = await context(req, { owner: true });
      const hours = await prisma.$transaction((tx) =>
        writeBusinessHours(tx, ctx.businessId, ctx.actor, {
          timezone: body.timezone,
          slotDurationMinutes: body.slotDurationMinutes,
          bookingLeadMinutes: body.bookingLeadMinutes,
          bookingHorizonDays: body.bookingHorizonDays,
          days: body.weeklyWindows,
        }),
      );
      res.json({ hours });
    }),
  );

  // ---- staff -------------------------------------------------------------------------------------
  router.get(
    '/staff',
    handle(async (req, res) => {
      const query = z.object({ includeInactive: z.enum(['true', 'false']).optional() }).parse(req.query);
      const ctx = await context(req);
      const { rows } = await listStaff(prisma, ctx.businessId, {
        includeInactive: query.includeInactive === 'true',
        withSchedule: true,
        limit: 200,
      });
      res.json({ staff: rows.map((row) => presentStaff(row)) });
    }),
  );

  router.post(
    '/staff',
    handle(async (req, res) => {
      const body = staffBody
        .extend({ reviewedDuplicateStaffIds: z.array(id).max(50).default([]) })
        .parse(req.body);
      const ctx = await context(req, { owner: true });
      const staff = await prisma.$transaction(async (tx) => {
        const candidates = await findStaffDuplicates(tx, ctx.businessId, body.name);
        if (!exactCandidates(candidates, body.reviewedDuplicateStaffIds))
          throw new BusinessError(
            'POSSIBLE_DUPLICATE',
            'A staff member with this name exists. Resend with reviewedDuplicateStaffIds listing every candidate.',
            { candidates },
          );
        return await createStaff(tx, ctx.businessId, ctx.actor, body);
      });
      res.status(201).json({ staff: presentStaff(staff) });
    }),
  );

  router.get(
    '/staff/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req);
      res.json({ staff: presentStaff(await getStaff(prisma, ctx.businessId, req.params.id)) });
    }),
  );

  router.patch(
    '/staff/:id',
    handle(async (req: IdRequest, res) => {
      const body = staffBody.partial().extend({ active: z.boolean().optional() }).strict().parse(req.body);
      const ctx = await context(req, { owner: true });
      res.json({ staff: presentStaff(await updateStaff(prisma, ctx.businessId, req.params.id, body)) });
    }),
  );

  /** Deactivate (staff referenced by bookings are never hard-deleted). */
  router.delete(
    '/staff/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req, { owner: true });
      await updateStaff(prisma, ctx.businessId, req.params.id, { active: false });
      res.json({ success: true });
    }),
  );

  router.get(
    '/staff/:id/schedule',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req);
      res.json({ schedule: presentSchedule(await getStaff(prisma, ctx.businessId, req.params.id)) });
    }),
  );

  router.put(
    '/staff/:id/schedule',
    handle(async (req: IdRequest, res) => {
      const body = scheduleBody.parse(req.body);
      const ctx = await context(req, { owner: true });
      const staff = await prisma.$transaction((tx) =>
        writeStaffSchedule(tx, {
          businessId: ctx.businessId,
          staffId: req.params.id,
          expectedVersion: body.expectedVersion,
          schedule: {
            windows: body.weeklyWindows,
            leave: body.leave.map((l) => ({
              startAtUtc: new Date(l.startAtUtc),
              endAtUtc: new Date(l.endAtUtc),
              reason: l.reason,
            })),
            bufferMinutes: body.bufferMinutes,
          },
        }),
      );
      res.json({ schedule: presentSchedule(staff) });
    }),
  );

  // ---- customers ------------------------------------------------------------------------------------
  router.get(
    '/customers',
    handle(async (req, res) => {
      const query = z
        .object({
          q: z.string().trim().max(200).optional(),
          status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
          ...listQuery,
        })
        .parse(req.query);
      const ctx = await context(req);
      const page = await searchCustomers(prisma, ctx.businessId, {
        query: query.q,
        status: query.status ?? 'ACTIVE',
        afterId: decodeIdCursor(query.cursor),
        limit: query.limit,
      });
      res.json({
        customers: page.rows.map((row) => presentCustomer(row)),
        nextCursor: page.hasMore ? idCursor(page.rows[page.rows.length - 1]!) : null,
      });
    }),
  );

  router.get(
    '/customers/duplicates',
    handle(async (req, res) => {
      const query = z
        .object({ name: z.string().trim().min(1).max(200), phone: z.string().max(60).optional() })
        .parse(req.query);
      const ctx = await context(req);
      const rows = await findCustomerDuplicates(prisma, ctx.businessId, query);
      res.json({ candidates: rows.slice(0, 50).map(presentDuplicate), tooManyCandidates: rows.length > 50 });
    }),
  );

  /** Duplicate-aware create: same name or phone needs `reviewedDuplicateCustomerIds` listing every candidate. */
  router.post(
    '/customers',
    handle(async (req, res) => {
      const body = customerBody
        .extend({ reviewedDuplicateCustomerIds: z.array(id).max(50).default([]) })
        .parse(req.body);
      const ctx = await context(req);
      const customer = await prisma.$transaction(async (tx) => {
        const candidates = await findCustomerDuplicates(tx, ctx.businessId, body);
        if (!exactCandidates(candidates, body.reviewedDuplicateCustomerIds))
          throw new BusinessError(
            'POSSIBLE_DUPLICATE',
            'Possible duplicate customers. Review them, then resend with reviewedDuplicateCustomerIds listing every candidate.',
            {
              candidates: candidates.slice(0, 50).map(presentDuplicate),
              tooManyCandidates: candidates.length > 50,
            },
          );
        return await createCustomer(tx, ctx.businessId, ctx.actor, body);
      });
      res.status(201).json({ customer: presentCustomer(customer, { includeNotes: true }) });
    }),
  );

  router.get(
    '/customers/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req);
      res.json({
        customer: presentCustomer(await getCustomer(prisma, ctx.businessId, req.params.id), {
          includeNotes: true,
        }),
      });
    }),
  );

  router.patch(
    '/customers/:id',
    handle(async (req: IdRequest, res) => {
      const body = customerBody
        .partial()
        .extend({ status: z.enum(['ACTIVE', 'ARCHIVED']).optional() })
        .strict()
        .parse(req.body);
      const ctx = await context(req);
      const customer = await updateCustomer(prisma, ctx.businessId, req.params.id, body);
      res.json({ customer: presentCustomer(customer, { includeNotes: true }) });
    }),
  );

  router.delete(
    '/customers/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req);
      res.json({
        success: true,
        ...(await deleteCustomer(prisma, ctx.businessId, req.params.id, req.query['hard'] === 'true')),
      });
    }),
  );

  // ---- slots ---------------------------------------------------------------------------------------
  router.get(
    '/slots',
    handle(async (req, res) => {
      const query = z
        .object({
          from: z.iso.date(),
          to: z.iso.date(),
          staffId: id.optional(),
          serviceId: id.optional(),
          durationMinutes: z.coerce.number().int().min(5).max(480).optional(),
          timezone: z.string().max(100).optional(),
          excludeBookingId: id.optional(),
        })
        .parse(req.query);
      const ctx = await context(req);
      const service = query.serviceId ? await getService(prisma, ctx.businessId, query.serviceId) : null;
      res.json(
        await bookingDays(prisma, {
          businessId: ctx.businessId,
          staffId: query.staffId,
          from: query.from,
          to: query.to,
          timezone: query.timezone,
          durationMinutes: query.durationMinutes ?? service?.durationMinutes,
          excludeBookingId: query.excludeBookingId,
        }),
      );
    }),
  );

  // ---- bookings --------------------------------------------------------------------------------
  router.get(
    '/bookings',
    handle(async (req, res) => {
      const query = z
        .object({
          from: datetime.optional(),
          to: datetime.optional(),
          customerId: id.optional(),
          staffId: id.optional(),
          status: bookingStatus.optional(),
          ...listQuery,
        })
        .parse(req.query);
      const ctx = await context(req);
      const timezone = await resolveBusinessTimezone(prisma, ctx.businessId);
      const page = await listBookings(prisma, ctx.businessId, {
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
        customerId: query.customerId,
        staffId: query.staffId,
        status: query.status,
        after: decodeBookingCursor(query.cursor),
        limit: query.limit,
      });
      res.json({
        timezone,
        bookings: page.rows.map((row) => presentBooking(row, timezone)),
        nextCursor: page.hasMore ? bookingCursor(page.rows[page.rows.length - 1]!) : null,
      });
    }),
  );

  router.get(
    '/bookings/:id',
    handle(async (req: IdRequest, res) => {
      const ctx = await context(req);
      const timezone = await resolveBusinessTimezone(prisma, ctx.businessId);
      res.json({
        booking: presentBooking(await getBooking(prisma, ctx.businessId, req.params.id), timezone),
      });
    }),
  );

  async function slotLength(businessId: string, serviceId?: string | null) {
    if (serviceId) return (await getService(prisma, businessId, serviceId)).durationMinutes;
    const settings = await prisma.businessSettings.findUnique({
      where: { businessId },
      select: { slotMinutes: true },
    });
    return settings?.slotMinutes ?? 30;
  }

  function endOf(
    start: Date,
    body: { endAtUtc?: string; durationMinutes?: number },
    fallbackMinutes: number,
  ) {
    const end = body.endAtUtc
      ? new Date(body.endAtUtc)
      : new Date(start.getTime() + (body.durationMinutes ?? fallbackMinutes) * 60_000);
    if (end <= start) throw new BusinessError('INVALID_ARGUMENT', 'The booking must end after it starts.');
    return end;
  }

  router.post(
    '/bookings',
    handle(async (req, res) => {
      const body = z
        .object({
          customerId: id,
          staffId: id.nullable().optional(),
          serviceId: id.nullable().optional(),
          startAtUtc: datetime,
          endAtUtc: datetime.optional(),
          durationMinutes: z.number().int().min(5).max(480).optional(),
          reason: text(2000),
          idempotencyKey: z.string().min(8).max(200).optional(),
        })
        .strict()
        .parse(req.body);
      const ctx = await context(req);
      const start = new Date(body.startAtUtc);
      const end = endOf(start, body, await slotLength(ctx.businessId, body.serviceId));
      const row = await prisma.$transaction((tx) =>
        createBookingInTx(tx, {
          businessId: ctx.businessId,
          customerId: body.customerId,
          staffId: body.staffId,
          serviceId: body.serviceId,
          start,
          end,
          reason: body.reason,
          createdBy: ctx.actor,
          idempotencyKey: body.idempotencyKey ? `rest:${ctx.businessId}:${body.idempotencyKey}` : undefined,
        }),
      );
      res.status(201).json({ booking: presentBooking(row) });
    }),
  );

  /** Reschedule / change staff / edit reason. A move keeps the original length unless a new one is given. */
  router.patch(
    '/bookings/:id',
    handle(async (req: IdRequest, res) => {
      const body = z
        .object({
          startAtUtc: datetime.optional(),
          endAtUtc: datetime.optional(),
          durationMinutes: z.number().int().min(5).max(480).optional(),
          staffId: id.nullable().optional(),
          serviceId: id.nullable().optional(),
          reason: text(2000),
          expectedScheduleVersion: z.number().int().min(0).optional(),
        })
        .strict()
        .parse(req.body);
      const ctx = await context(req);
      const current = await getBooking(prisma, ctx.businessId, req.params.id);
      const start = body.startAtUtc ? new Date(body.startAtUtc) : current.startsAt;
      const length = (current.endsAt.getTime() - current.startsAt.getTime()) / 60_000;
      const end =
        body.endAtUtc || body.durationMinutes || body.startAtUtc
          ? endOf(start, body, length)
          : current.endsAt;
      const row = await prisma.$transaction((tx) =>
        rescheduleBookingInTx(tx, {
          businessId: ctx.businessId,
          bookingId: current.id,
          start,
          end,
          staffId: body.staffId,
          serviceId: body.serviceId,
          reason: body.reason,
          expectedScheduleVersion: body.expectedScheduleVersion ?? current.scheduleVersion,
        }),
      );
      res.json({ booking: presentBooking(row) });
    }),
  );

  router.patch(
    '/bookings/:id/status',
    handle(async (req: IdRequest, res) => {
      const body = z
        .object({
          status: bookingStatus,
          cancellationReason: text(2000),
          expectedScheduleVersion: z.number().int().min(0).optional(),
        })
        .strict()
        .parse(req.body);
      const ctx = await context(req);
      const row = await prisma.$transaction((tx) =>
        setBookingStatusInTx(tx, {
          businessId: ctx.businessId,
          bookingId: req.params.id,
          status: body.status,
          cancellationReason: body.cancellationReason,
          expectedScheduleVersion: body.expectedScheduleVersion,
        }),
      );
      res.json({ booking: presentBooking(row) });
    }),
  );

  return router;
}
