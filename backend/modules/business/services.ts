/**
 * Services: what the business sells or books (a haircut, treatment, class, consultation, repair visit…).
 * New in the generic platform (no D10 equivalent). A booking may reference a service; when it does, the
 * service's duration drives the slot length. Services are never hard-deleted — DELETE sets `active=false`.
 */
import type { Service } from '../../generated/prisma/client';
import { BusinessError, type BusinessDb } from './errors';
import { nameKey } from './staff';

export const DEFAULT_CURRENCY = 'INR';

export function presentService(row: Service) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    duration_minutes: row.durationMinutes,
    /** Minor units (paise/cents); null = price on request. */
    price_amount: row.priceAmount,
    currency: row.currency,
    active: row.active,
    sort_order: row.sortOrder,
    updated_at: row.updatedAt.toISOString(),
  };
}

export async function listServices(
  db: BusinessDb,
  businessId: string,
  options: { includeInactive?: boolean } = {},
) {
  return await db.service.findMany({
    where: { businessId, ...(options.includeInactive ? {} : { active: true }) },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    take: 500,
  });
}

export async function getService(db: BusinessDb, businessId: string, serviceId: string) {
  const row = await db.service.findFirst({ where: { id: serviceId, businessId } });
  if (!row) throw new BusinessError('NOT_FOUND', 'Service not found in this business.');
  return row;
}

/** An active service of this business (for booking). */
export async function getBookableService(db: BusinessDb, businessId: string, serviceId: string) {
  const row = await getService(db, businessId, serviceId);
  if (!row.active) throw new BusinessError('INVALID_STATE', 'This service is no longer offered.');
  return row;
}

export interface ServiceInput {
  name: string;
  description?: string | null;
  durationMinutes: number;
  priceAmount?: number | null;
  currency?: string;
  sortOrder?: number;
}

export function validateServiceInput<T extends Partial<ServiceInput>>(input: T): T {
  if (input.name !== undefined && !input.name.trim())
    throw new BusinessError('INVALID_ARGUMENT', 'Service name is required.');
  if (
    input.durationMinutes !== undefined &&
    (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 5 || input.durationMinutes > 480)
  )
    throw new BusinessError('INVALID_ARGUMENT', 'Service duration must be 5–480 minutes.');
  if (
    input.priceAmount !== undefined &&
    input.priceAmount !== null &&
    (!Number.isInteger(input.priceAmount) || input.priceAmount < 0)
  )
    throw new BusinessError('INVALID_ARGUMENT', 'Price must be a non-negative whole amount in minor units.');
  if (input.currency !== undefined && !/^[A-Z]{3}$/.test(input.currency))
    throw new BusinessError('INVALID_ARGUMENT', 'Currency must be a 3-letter ISO code, e.g. INR.');
  return input;
}

async function assertNameFree(db: BusinessDb, businessId: string, name: string, exceptId?: string) {
  const clash = await db.service.findFirst({
    where: { businessId, nameKey: nameKey(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true, active: true },
  });
  if (clash)
    throw new BusinessError(
      'CONFLICT',
      clash.active
        ? 'A service with this name already exists.'
        : 'An inactive service with this name exists. Reactivate it instead.',
      { service_id: clash.id },
    );
}

export async function createService(db: BusinessDb, businessId: string, raw: ServiceInput) {
  const input = validateServiceInput(raw);
  await assertNameFree(db, businessId, input.name);
  return await db.service.create({
    data: {
      businessId,
      name: input.name.trim(),
      nameKey: nameKey(input.name),
      description: input.description?.trim() || null,
      durationMinutes: input.durationMinutes,
      priceAmount: input.priceAmount ?? null,
      currency: input.currency ?? DEFAULT_CURRENCY,
      sortOrder: input.sortOrder ?? 0,
    },
  });
}

export async function updateService(
  db: BusinessDb,
  businessId: string,
  serviceId: string,
  raw: Partial<ServiceInput> & { active?: boolean },
) {
  const input = validateServiceInput(raw);
  await getService(db, businessId, serviceId);
  if (input.name !== undefined) await assertNameFree(db, businessId, input.name, serviceId);
  return await db.service.update({
    where: { id: serviceId },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim(), nameKey: nameKey(input.name) } : {}),
      ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
      ...(input.durationMinutes !== undefined ? { durationMinutes: input.durationMinutes } : {}),
      ...(input.priceAmount !== undefined ? { priceAmount: input.priceAmount } : {}),
      ...(input.currency !== undefined ? { currency: input.currency } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    },
  });
}

/** Soft delete: bookings keep pointing at the row. */
export async function deactivateService(db: BusinessDb, businessId: string, serviceId: string) {
  return await updateService(db, businessId, serviceId, { active: false });
}
