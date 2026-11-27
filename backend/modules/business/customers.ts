/**
 * Customers. Port of D10 routes/customers.ts (list/create/update/archive, C### numbering via an atomic
 * per-business counter) and the duplicate detection from modules/mcp/domain.ts (same name, case-insensitive,
 * or same E.164 phone; up to 51 candidates so ">50" is detectable).
 */
import type { CustomerGender, Customer, Prisma } from '../../generated/prisma/client';
import { normalizePhone } from '../../lib/phone';
import { nameKey } from './staff';
import { BusinessError, type BusinessDb } from './errors';

export const customerNumberLabel = (value: number) => `C${String(value).padStart(3, '0')}`;

export function presentCustomer(row: Customer, options: { includeNotes?: boolean } = {}) {
  return {
    id: row.id,
    customer_number: customerNumberLabel(row.customerNumber),
    name: row.name,
    phone: row.phone,
    phone_ext: row.phoneExt,
    email: row.email,
    date_of_birth: row.dateOfBirth ? row.dateOfBirth.toISOString().slice(0, 10) : null,
    gender: row.gender,
    status: row.status,
    ...(options.includeNotes ? { notes: row.notes } : {}),
    created_at: row.createdAt.toISOString(),
  };
}

/** Normalise to E.164; throws INVALID_ARGUMENT for unreadable input. */
export function parseCustomerPhone(raw: string | null | undefined) {
  if (raw === undefined || raw === null || raw.trim() === '') return null;
  const phone = normalizePhone(raw);
  if (!phone)
    throw new BusinessError('INVALID_ARGUMENT', 'Enter a valid phone number including country code.');
  return phone;
}

export async function getCustomer(db: BusinessDb, businessId: string, customerId: string) {
  const row = await db.customer.findFirst({ where: { id: customerId, businessId } });
  if (!row) throw new BusinessError('NOT_FOUND', 'Customer not found in this business.');
  return row;
}

/**
 * Search by name, email, phone digits or customer number (C012 / 12). Name and email are case-insensitive.
 */
export async function searchCustomers(
  db: BusinessDb,
  businessId: string,
  options: { query?: string; afterId?: string; limit: number; status?: 'ACTIVE' | 'ARCHIVED' },
) {
  const query = options.query?.trim();
  const or: Prisma.CustomerWhereInput[] = [];
  if (query) {
    or.push(
      { name: { contains: query, mode: 'insensitive' } },
      { email: { contains: query, mode: 'insensitive' } },
    );
    const digits = query.replace(/\D/g, '');
    if (digits.length >= 3 && /^[\d\s+\-().]+$/.test(query)) {
      or.push({ phone: { contains: digits } });
      const e164 = normalizePhone(query)?.e164;
      if (e164) or.push({ phone: e164 });
    }
    const number = /^(?:c|pt)?0*(\d{1,9})$/i.exec(query.replace(/\s/g, ''));
    if (number) or.push({ customerNumber: Number(number[1]) });
  }
  const rows = await db.customer.findMany({
    where: {
      businessId,
      ...(options.status ? { status: options.status } : {}),
      ...(options.afterId ? { id: { gt: options.afterId } } : {}),
      ...(or.length ? { OR: or } : {}),
    },
    orderBy: { id: 'asc' },
    take: options.limit + 1,
  });
  return { rows: rows.slice(0, options.limit), hasMore: rows.length > options.limit };
}

export async function findCustomerDuplicates(
  db: BusinessDb,
  businessId: string,
  input: { name: string; phone?: string | null },
) {
  const phone = parseCustomerPhone(input.phone);
  return await db.customer.findMany({
    where: {
      businessId,
      OR: [{ nameKey: nameKey(input.name) }, ...(phone ? [{ phone: phone.e164 }] : [])],
    },
    select: { id: true, customerNumber: true, name: true, phone: true, status: true },
    orderBy: { id: 'asc' },
    take: 51,
  });
}

export function presentDuplicate(row: {
  id: string;
  customerNumber: number;
  name: string;
  phone: string | null;
  status: string;
}) {
  return {
    id: row.id,
    customer_number: customerNumberLabel(row.customerNumber),
    name: row.name,
    phone: row.phone,
    status: row.status,
  };
}

export interface CustomerInput {
  name: string;
  phone?: string | null;
  email?: string | null;
  /** YYYY-MM-DD */
  dateOfBirth?: string | null;
  gender?: CustomerGender | null;
  notes?: string | null;
}

const dob = (value: string | null | undefined) =>
  value ? new Date(`${value}T00:00:00Z`) : value === null ? null : undefined;

/** Create with the next per-business customer number (atomic counter, D10 Business.nextCustomerNumber). */
export async function createCustomer(
  tx: BusinessDb,
  businessId: string,
  actor: string,
  input: CustomerInput,
  options: { creationKey?: string } = {},
) {
  const phone = parseCustomerPhone(input.phone);
  const settings = await tx.businessSettings.upsert({
    where: { businessId },
    create: { businessId, nextCustomerNumber: 2 },
    update: { nextCustomerNumber: { increment: 1 } },
    select: { nextCustomerNumber: true },
  });
  return await tx.customer.create({
    data: {
      businessId,
      customerNumber: settings.nextCustomerNumber - 1,
      name: input.name.trim(),
      nameKey: nameKey(input.name),
      phone: phone?.e164 ?? null,
      phoneExt: phone?.ext ?? null,
      email: input.email?.trim() || null,
      dateOfBirth: dob(input.dateOfBirth) ?? null,
      gender: input.gender ?? null,
      notes: input.notes?.trim() || null,
      creationKey: options.creationKey,
      createdBy: actor,
    },
  });
}

export async function updateCustomer(
  db: BusinessDb,
  businessId: string,
  customerId: string,
  input: Partial<CustomerInput> & { status?: 'ACTIVE' | 'ARCHIVED' },
) {
  await getCustomer(db, businessId, customerId);
  const phone = input.phone !== undefined ? parseCustomerPhone(input.phone) : undefined;
  return await db.customer.update({
    where: { id: customerId },
    data: {
      ...(input.name !== undefined ? { name: input.name.trim(), nameKey: nameKey(input.name) } : {}),
      ...(phone !== undefined ? { phone: phone?.e164 ?? null, phoneExt: phone?.ext ?? null } : {}),
      ...(input.email !== undefined ? { email: input.email?.trim() || null } : {}),
      ...(input.dateOfBirth !== undefined ? { dateOfBirth: dob(input.dateOfBirth) } : {}),
      ...(input.gender !== undefined ? { gender: input.gender } : {}),
      ...(input.notes !== undefined ? { notes: input.notes?.trim() || null } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    },
  });
}

/** Archive by default (D10); hard delete only when the customer has no bookings. */
export async function deleteCustomer(db: BusinessDb, businessId: string, customerId: string, hard = false) {
  await getCustomer(db, businessId, customerId);
  if (!hard) {
    await db.customer.update({ where: { id: customerId }, data: { status: 'ARCHIVED' } });
    return { archived: true };
  }
  if (await db.booking.count({ where: { customerId } }))
    throw new BusinessError('INVALID_STATE', 'This customer has bookings; archive instead.');
  await db.customer.delete({ where: { id: customerId } });
  return { deleted: true };
}
