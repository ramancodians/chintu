import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Prisma, type PrismaClient } from '../../generated/prisma/client';
import { normalizePlivoCallerNumber } from '../../lib/phone';
import { createBookingInTx } from '../business/bookings';
import { createCustomer } from '../business/customers';
import { BusinessError } from '../business/errors';
import { resolveBusinessTimezone } from '../business/hours';
import { bookingDays, requireBookingSlot } from '../business/slots';
import { addLocalDays, isLocalDate, localDateOf } from '../business/time';
import { businessReceptionCallProvider } from './post-call-store';
import { verifyBusinessReceptionCallBinding, verifyBusinessReceptionFormOwner } from './reception-form-store';
import type { BusinessReceptionRoute } from './reception-route';
import type { BusinessAgentUseFence } from './runtime-demand';

type Db = Pick<PrismaClient, '$transaction'>;
type Tx = Prisma.TransactionClient;
type Owner = { businessId: string; ownerUserId: string };
type BoundCall = { route: BusinessReceptionRoute; use: BusinessAgentUseFence };
type Selection = {
  serviceId: string;
  serviceName: string;
  durationMinutes: number;
  startAtUtc: string;
  endAtUtc: string;
  timezone: string;
};
type Failure = { status: 'unavailable' | 'slot_unavailable' };
type Prepared = ({ status: 'prepared'; operationId: string } & Selection) | Failure;
type BookingResult = ({ status: 'booked'; bookingId: string } & Selection) | Failure;
type Operation = Prisma.BusinessReceptionBookingOperationGetPayload<object>;
type EligibleService = { id: string; name: string; durationMinutes: number };

const maxServices = 24;
const maxSlots = 5;
const defaultSearchDays = 14;
const previewLifetimeMs = 120_000;
const bookingActor = 'agent:business-reception';
const serviceIdsSchema = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(maxServices);
const opaqueId = z.uuid();
const utcDate = z.iso.datetime();
const spokenText = (value: string) => value.normalize('NFC').trim();
const unsafeVoiceText = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;

function voiceLabel(value: string) {
  const label = spokenText(value);
  return label.length > 0 && label.length <= 120 && !unsafeVoiceText.test(label) ? label : null;
}

function normalizedCaller(callerNumber: string | undefined) {
  return typeof callerNumber === 'string' && callerNumber.length <= 64
    ? normalizePlivoCallerNumber(callerNumber)
    : null;
}

async function bookingPolicy(tx: Tx, owner: Owner) {
  return tx.businessReceptionBookingPolicy.findUnique({
    where: { businessId: owner.businessId, ownerUserId: owner.ownerUserId },
    select: { serviceIds: true, version: true },
  });
}

async function receptionFlag(tx: Tx, businessId: string, lock = false) {
  const [rule] = await tx.$queryRaw<Array<{ updatedBy: string; allowBookings: boolean }>>`
    SELECT "updatedBy", "allowBookings" FROM "ReceptionRule" WHERE "businessId" = ${businessId}
    ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}
  `;
  return rule ?? null;
}

export async function getBusinessReceptionBookingPolicy(db: Db, owner: Owner) {
  return db.$transaction(
    async (tx) => {
      if (!(await verifyBusinessReceptionFormOwner(tx, owner))) return null;
      const policy = await bookingPolicy(tx, owner);
      const rule = await receptionFlag(tx, owner.businessId);
      const serviceIds = policy?.serviceIds ?? [];
      return {
        version: policy?.version ?? 0,
        serviceIds,
        enabled: Boolean(rule?.allowBookings && rule.updatedBy === owner.ownerUserId && serviceIds.length),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Change the existing reception opt-in and service allowlist together as the verified owner. */
export async function setBusinessReceptionBookingPolicy(
  db: Db,
  input: Owner & { enabled: boolean; serviceIds: readonly string[] },
) {
  const parsed = serviceIdsSchema.safeParse(input.serviceIds);
  if (!parsed.success || typeof input.enabled !== 'boolean') return null;
  const serviceIds = input.enabled ? [...new Set(parsed.data)].sort() : [];
  if (input.enabled && !serviceIds.length) return null;

  return db.$transaction(async (tx) => {
    if (!(await verifyBusinessReceptionFormOwner(tx, input, true))) return null;
    const where = { businessId: input.businessId };
    const rule = await receptionFlag(tx, input.businessId, true);
    if (input.enabled && rule && rule.updatedBy !== input.ownerUserId) return null;
    if (serviceIds.length) {
      const services = await tx.$queryRaw<Array<{ id: string; name: string; durationMinutes: number }>>`
        SELECT "id", "name", "durationMinutes" FROM "Service"
        WHERE "businessId" = ${input.businessId} AND "active" AND "id" IN (${Prisma.join(serviceIds)})
        FOR SHARE
      `;
      if (services.length !== serviceIds.length || services.some((service) => !approvedLabel(service)))
        return null;
    }

    const existing = await bookingPolicy(tx, input);
    const sameAllowlist =
      existing &&
      existing.serviceIds.length === serviceIds.length &&
      existing.serviceIds.every((id, index) => id === serviceIds[index]);
    if (sameAllowlist && (rule?.allowBookings ?? false) === input.enabled) {
      return { enabled: input.enabled, serviceIds, version: existing.version };
    }
    if (!existing && !rule?.allowBookings && !input.enabled)
      return { enabled: false, serviceIds, version: 0 };

    const data = { ownerUserId: input.ownerUserId, serviceIds };
    const saved = await tx.businessReceptionBookingPolicy.upsert({
      where,
      create: { ...where, ...data },
      update: { ...data, version: { increment: 1 } },
      select: { version: true },
    });
    if (rule) {
      await tx.receptionRule.update({
        where,
        data: { allowBookings: input.enabled, version: { increment: 1 } },
      });
    } else if (input.enabled) {
      // Saving a booking preference does not enable the inbound receptionist itself.
      await tx.receptionRule.create({
        data: {
          ...where,
          allowBookings: true,
          enabled: false,
          mode: 'ALWAYS',
          localHours: [],
          approvedAnswers: [],
          fallback: 'TAKE_MESSAGE',
          updatedBy: input.ownerUserId,
        },
      });
    }
    return { enabled: input.enabled, serviceIds, version: saved.version };
  });
}

type BookingContext = {
  businessId: string;
  callBindingHash: string;
  policy: { serviceIds: string[]; version: number };
  phone: string;
  now: Date;
};

async function bookingContext(tx: Tx, input: BoundCall, lock = false): Promise<BookingContext | null> {
  const callBindingHash = await verifyBusinessReceptionCallBinding(tx, input);
  if (!callBindingHash) return null;
  const { businessId, ownerUserId } = input.route;
  const rule = await receptionFlag(tx, businessId);
  if (!rule?.allowBookings || rule.updatedBy !== ownerUserId) return null;
  const policy = await bookingPolicy(tx, input.route);
  if (!policy?.serviceIds.length) return null;

  // The private ANI was recorded at verified media start. Serialize changes for a single call on its row.
  const [caller] = await tx.$queryRaw<Array<{ phone: string }>>`
    SELECT call."remoteNumber" AS "phone"
    FROM "BusinessReceptionPostCall" post
    JOIN "Call" call ON call."id" = post."callId" AND call."businessId" = post."businessId"
      AND call."provider" = ${businessReceptionCallProvider} AND call."direction" = 'INBOUND'
      AND call."status" = 'ANSWERED' AND call."remoteNumber" IS NOT NULL
    WHERE post."useId" = ${input.use.id} AND post."businessId" = ${businessId}
      AND post."callBindingHash" = ${callBindingHash}
    ${lock ? Prisma.sql`FOR UPDATE OF post` : Prisma.empty}
  `;
  if (!caller || normalizedCaller(caller.phone) !== caller.phone) return null;
  const [clock] = await tx.$queryRaw<
    Array<{ now: Date }>
  >`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS "now"`;
  return clock ? { businessId, callBindingHash, policy, phone: caller.phone, now: clock.now } : null;
}

function approvedLabel(service: EligibleService) {
  const name = voiceLabel(service.name);
  return name && service.durationMinutes >= 5 && service.durationMinutes <= 480
    ? { id: service.id, name, durationMinutes: service.durationMinutes }
    : null;
}

async function approvedService(tx: Tx, context: BookingContext, serviceId: string, lock = false) {
  if (!context.policy.serviceIds.includes(serviceId)) return null;
  const [service] = await tx.$queryRaw<EligibleService[]>`
    SELECT "id", "name", "durationMinutes" FROM "Service"
    WHERE "id" = ${serviceId} AND "businessId" = ${context.businessId} AND "active"
    ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}
  `;
  return service ? approvedLabel(service) : null;
}

export async function listBusinessReceptionBookingServices(db: Db, input: BoundCall) {
  return db.$transaction(async (tx) => {
    const context = await bookingContext(tx, input);
    if (!context) return null;
    const timezone = await resolveBusinessTimezone(tx, context.businessId);
    const services = await tx.service.findMany({
      where: { businessId: context.businessId, id: { in: context.policy.serviceIds }, active: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, durationMinutes: true },
    });
    return { timezone, services: services.flatMap((service) => approvedLabel(service) ?? []) };
  });
}

export async function listBusinessReceptionBookingSlots(
  db: Db,
  input: BoundCall & { serviceId: string; date?: string },
) {
  if (input.date !== undefined && !isLocalDate(input.date)) return null;
  return db.$transaction(async (tx) => {
    const context = await bookingContext(tx, input);
    const service = context && (await approvedService(tx, context, input.serviceId));
    if (!context || !service) return null;
    const timezone = await resolveBusinessTimezone(tx, context.businessId);
    const today = localDateOf(context.now, timezone);
    const result = await bookingDays(tx, {
      businessId: context.businessId,
      durationMinutes: service.durationMinutes,
      timezone,
      from: input.date ?? today,
      to: input.date ?? addLocalDays(today, defaultSearchDays - 1),
      now: context.now,
    });
    return {
      serviceId: service.id,
      serviceName: service.name,
      durationMinutes: service.durationMinutes,
      timezone,
      slots: result.days
        .flatMap(({ available }) => available)
        .slice(0, maxSlots)
        .map(({ startAtUtc, endAtUtc }) => ({ startAtUtc, endAtUtc })),
    };
  });
}

function selectionView(operation: Operation): Selection {
  return {
    serviceId: operation.serviceId,
    serviceName: operation.serviceName,
    durationMinutes: operation.durationMinutes,
    startAtUtc: operation.startsAt.toISOString(),
    endAtUtc: operation.endsAt.toISOString(),
    timezone: operation.timezone,
  };
}

function domainFailure(error: unknown): Failure {
  if (!(error instanceof BusinessError)) throw error;
  return {
    status: ['SLOT_UNAVAILABLE', 'SCHEDULE_CONFLICT', 'STALE_PREVIEW'].includes(error.code)
      ? 'slot_unavailable'
      : 'unavailable',
  };
}

async function bookingContact(
  tx: Tx,
  context: BookingContext,
  input: { operationId: string; name: string; phone: string },
) {
  // Lock the native capacity row before looking up the voice-lane key so concurrent calls see committed contacts.
  const [settings] = await tx.$queryRaw<Array<{ businessId: string }>>`
    SELECT "businessId" FROM "BusinessSettings"
    WHERE "businessId" = ${context.businessId} AND "hoursConfiguredAt" IS NOT NULL
    FOR UPDATE
  `;
  if (!settings) throw new BusinessError('INVALID_STATE', 'Business booking hours are unavailable.');
  const digest = createHash('sha256')
    .update(JSON.stringify([context.businessId, input.phone, input.name]))
    .digest('hex');
  const stableKey = `${bookingActor}:customer:${digest}`;
  const [prior] = await tx.$queryRaw<
    Array<{
      id: string;
      businessId: string;
      status: string;
      name: string;
      phone: string | null;
      createdBy: string;
    }>
  >`
    SELECT "id", "businessId", "status", "name", "phone", "createdBy"
    FROM "Customer" WHERE "creationKey" = ${stableKey} AND "businessId" = ${context.businessId}
    FOR SHARE
  `;
  if (
    prior?.businessId === context.businessId &&
    prior.createdBy === bookingActor &&
    prior.status === 'ACTIVE' &&
    prior.phone === input.phone &&
    spokenText(prior.name) === input.name
  )
    return prior.id;

  const customer = await createCustomer(
    tx,
    context.businessId,
    bookingActor,
    { name: input.name, phone: input.phone },
    { creationKey: prior ? `${bookingActor}:customer:${input.operationId}` : stableKey },
  );
  return customer.id;
}

/** Pin a preview from a real current slot. Saving a preview never creates a customer or booking. */
export async function prepareBusinessReceptionBooking(
  db: Db,
  input: BoundCall & { serviceId: string; startAtUtc: string; customerName: string; callerNumber: string },
): Promise<Prepared> {
  const name = typeof input.customerName === 'string' ? voiceLabel(input.customerName) : null;
  const phone = normalizedCaller(input.callerNumber);
  const start = utcDate.safeParse(input.startAtUtc);
  if (!name || !phone || !start.success) return { status: 'unavailable' };
  try {
    return await db.$transaction(async (tx) => {
      const context = await bookingContext(tx, input, true);
      if (!context || context.phone !== phone) return { status: 'unavailable' };
      const service = await approvedService(tx, context, input.serviceId, true);
      if (!service) return { status: 'unavailable' };
      const timezone = await resolveBusinessTimezone(tx, context.businessId);
      const startsAt = new Date(start.data);
      const endsAt = new Date(startsAt.getTime() + service.durationMinutes * 60_000);
      await requireBookingSlot(tx, { businessId: context.businessId, start: startsAt, end: endsAt });

      const useId = input.use.id;
      const previous = await tx.businessReceptionBookingOperation.findUnique({ where: { useId } });
      if (
        previous &&
        (previous.businessId !== context.businessId ||
          previous.callBindingHash !== context.callBindingHash ||
          previous.status === 'BOOKED')
      ) {
        return { status: 'unavailable' };
      }
      const data = {
        businessId: context.businessId,
        callBindingHash: context.callBindingHash,
        policyVersion: context.policy.version,
        operationId: randomUUID(),
        customerName: name,
        serviceId: service.id,
        serviceName: service.name,
        durationMinutes: service.durationMinutes,
        startsAt,
        endsAt,
        timezone,
        expiresAt: new Date(context.now.getTime() + previewLifetimeMs),
        status: 'PREPARED' as const,
      };
      const operation = await tx.businessReceptionBookingOperation.upsert({
        where: { useId },
        create: { useId, ...data },
        update: data,
      });
      return { status: 'prepared', operationId: operation.operationId, ...selectionView(operation) };
    });
  } catch (error) {
    return domainFailure(error);
  }
}

/** Discard an exact uncommitted preview, including its temporary caller name. */
export async function cancelBusinessReceptionBookingPreview(
  db: Db,
  input: BoundCall & { operationId: string },
) {
  if (!opaqueId.safeParse(input.operationId).success) return false;
  return db.$transaction(async (tx) => {
    const context = await bookingContext(tx, input, true);
    if (!context) return false;
    const operation = await tx.businessReceptionBookingOperation.findUnique({
      where: {
        useId: input.use.id,
        operationId: input.operationId,
        businessId: context.businessId,
        callBindingHash: context.callBindingHash,
      },
    });
    if (!operation || operation.status === 'BOOKED') return false;
    if (operation.status === 'CANCELLED') return true;
    await tx.businessReceptionBookingOperation.update({
      where: { useId: input.use.id },
      data: { status: 'CANCELLED', customerName: null },
    });
    return true;
  });
}

/** The trusted caller handler invokes this only after the exact prepared appointment was affirmed. */
export async function confirmBusinessReceptionBooking(
  db: Db,
  input: BoundCall & { operationId: string; callerNumber: string },
): Promise<BookingResult> {
  const phone = normalizedCaller(input.callerNumber);
  if (!phone || !opaqueId.safeParse(input.operationId).success) return { status: 'unavailable' };
  try {
    return await db.$transaction(async (tx) => {
      const context = await bookingContext(tx, input, true);
      if (!context || context.phone !== phone) return { status: 'unavailable' };
      const operation = await tx.businessReceptionBookingOperation.findUnique({
        where: {
          useId: input.use.id,
          operationId: input.operationId,
          businessId: context.businessId,
          callBindingHash: context.callBindingHash,
        },
      });
      if (!operation) return { status: 'unavailable' };
      if (operation.status === 'BOOKED' && operation.bookingId) {
        return { status: 'booked', bookingId: operation.bookingId, ...selectionView(operation) };
      }
      if (
        operation.status !== 'PREPARED' ||
        !operation.customerName ||
        operation.policyVersion !== context.policy.version ||
        operation.expiresAt <= context.now
      ) {
        return { status: 'unavailable' };
      }
      const service = await approvedService(tx, context, operation.serviceId, true);
      if (
        !service ||
        service.name !== operation.serviceName ||
        service.durationMinutes !== operation.durationMinutes
      ) {
        return { status: 'unavailable' };
      }

      // A signed caller number authorizes this new appointment contact, not a lookup of someone else's record.
      const customerId = await bookingContact(tx, context, {
        name: operation.customerName,
        phone,
        operationId: operation.operationId,
      });
      const booking = await createBookingInTx(tx, {
        businessId: context.businessId,
        customerId,
        serviceId: service.id,
        start: operation.startsAt,
        end: operation.endsAt,
        expectedBusinessTimezone: operation.timezone,
        createdBy: bookingActor,
        idempotencyKey: `${bookingActor}:booking:${operation.operationId}`,
      });
      await tx.businessReceptionBookingOperation.update({
        where: { useId: input.use.id },
        data: { status: 'BOOKED', bookingId: booking.id, customerName: null },
      });
      return { status: 'booked', bookingId: booking.id, ...selectionView(operation) };
    });
  } catch (error) {
    return domainFailure(error);
  }
}
