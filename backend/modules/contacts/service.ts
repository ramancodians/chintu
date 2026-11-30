/**
 * Business contact book. One lookup over three tables, all scoped by a trusted businessId:
 *   - Contact   (this module): suppliers, vendors, family, anyone who is not a customer or staff
 *   - Customer  (business module, read only here)
 *   - Staff     (business module, read only here)
 * Ids are `<kind>:<row id>` so a resolved id always says which table it came from. Every query filters by
 * businessId, so an id from another business resolves to null, never to that business's row.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/client';
import { DEFAULT_COUNTRY_CODE, normalizePhone } from '../../lib/phone';

export type ContactsDb = PrismaClient | Prisma.TransactionClient;
export type BusinessContactKind = 'contact' | 'customer' | 'staff';

export interface BusinessContact {
  /** `contact:<cuid>` | `customer:<cuid>` | `staff:<cuid>`. */
  id: string;
  kind: BusinessContactKind;
  name: string;
  /** E.164, or null when the stored number is missing or not dialable. */
  phone: string | null;
  email: string | null;
  notes?: string | null;
  /** Contact-book relationship ("supplier", "family"); null for customers and staff. */
  label?: string | null;
}

export const CONTACT_KINDS: readonly BusinessContactKind[] = ['contact', 'customer', 'staff'];
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;

export class ContactError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'INVALID_ARGUMENT' | 'DUPLICATE' | 'READ_ONLY',
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
  get status(): number {
    return this.code === 'NOT_FOUND' ? 404 : this.code === 'DUPLICATE' ? 409 : 400;
  }
}

export function encodeContactId(kind: BusinessContactKind, rowId: string): string {
  return `${kind}:${rowId}`;
}

/** `customer:abc` → { kind: 'customer', rowId: 'abc' }. Anything else (bare ids, unknown kinds) → null. */
export function parseContactId(id: string): { kind: BusinessContactKind; rowId: string } | null {
  if (typeof id !== 'string') return null;
  const at = id.indexOf(':');
  if (at <= 0) return null;
  const kind = id.slice(0, at) as BusinessContactKind;
  const rowId = id.slice(at + 1).trim();
  if (!CONTACT_KINDS.includes(kind) || !rowId || rowId.length > 64) return null;
  return { kind, rowId };
}

const dialable = (phone: string | null | undefined) => (phone ? (normalizePhone(phone)?.e164 ?? null) : null);
const nameKeyOf = (name: string) => name.trim().toLowerCase();

/** Stored spellings of one E.164 number (legacy rows may lack the + or carry the bare national number). */
function storedVariants(e164: string): string[] {
  const variants = new Set([e164, e164.slice(1)]);
  if (e164.startsWith(DEFAULT_COUNTRY_CODE)) {
    const national = e164.slice(DEFAULT_COUNTRY_CODE.length);
    variants.add(national);
    variants.add(`0${national}`);
  }
  return [...variants];
}

type ContactRow = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  label: string | null;
  notes: string | null;
};
type PersonRow = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  notes?: string | null;
};

export function serializeContact(row: ContactRow): BusinessContact {
  return {
    id: encodeContactId('contact', row.id),
    kind: 'contact',
    name: row.name,
    phone: dialable(row.phone),
    email: row.email,
    notes: row.notes,
    label: row.label,
  };
}

function serializePerson(kind: 'customer' | 'staff', row: PersonRow): BusinessContact {
  return {
    id: encodeContactId(kind, row.id),
    kind,
    name: row.name,
    phone: dialable(row.phone),
    email: row.email,
    notes: row.notes ?? null,
    label: null,
  };
}

const contactSelect = { id: true, name: true, phone: true, email: true, label: true, notes: true } as const;
const customerSelect = { id: true, name: true, phone: true, email: true, notes: true } as const;
const staffSelect = { id: true, name: true, phone: true, email: true } as const;

/** Phone filters for a query that looks like a number fragment (≥ 3 digits, only phone punctuation). */
function phoneFilters(query: string): Array<{ phone: { contains: string } } | { phone: { in: string[] } }> {
  const digits = query.replace(/\D/g, '');
  if (digits.length < 3 || !/^[\d\s+\-().]+$/.test(query)) return [];
  const filters: Array<{ phone: { contains: string } } | { phone: { in: string[] } }> = [
    { phone: { contains: digits.replace(/^0+/, '') || digits } },
  ];
  const e164 = normalizePhone(query)?.e164;
  if (e164) filters.push({ phone: { in: storedVariants(e164) } });
  return filters;
}

/**
 * Search the business's contact book (contacts + active customers + active staff) by a name or phone fragment,
 * case-insensitive. An empty query lists the first `limit` entries alphabetically.
 */
export async function searchContacts(
  db: ContactsDb,
  businessId: string,
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
): Promise<BusinessContact[]> {
  if (!businessId) return [];
  const take = Math.min(Math.max(Math.trunc(Number(limit) || DEFAULT_SEARCH_LIMIT), 1), MAX_SEARCH_LIMIT);
  const q = (typeof query === 'string' ? query : '').trim().slice(0, 100);
  const name = q ? [{ name: { contains: q, mode: 'insensitive' as const } }] : [];
  const phones = q ? phoneFilters(q) : [];
  const or = (extra: object[] = []) => (q ? { OR: [...name, ...phones, ...extra] } : {});

  const [contacts, customers, staff] = await Promise.all([
    db.contact.findMany({
      where: { businessId, ...or([{ label: { contains: q, mode: 'insensitive' } }]) },
      select: contactSelect,
      orderBy: { nameKey: 'asc' },
      take,
    }),
    db.customer.findMany({
      where: { businessId, status: 'ACTIVE', ...or() },
      select: customerSelect,
      orderBy: { nameKey: 'asc' },
      take,
    }),
    db.staff.findMany({
      where: { businessId, active: true, ...or() },
      select: staffSelect,
      orderBy: { nameKey: 'asc' },
      take,
    }),
  ]);

  const key = q.toLowerCase();
  const rank = (c: BusinessContact) => (key && c.name.toLowerCase().startsWith(key) ? 0 : 1);
  return [
    ...contacts.map(serializeContact),
    ...customers.map((row) => serializePerson('customer', row)),
    ...staff.map((row) => serializePerson('staff', row)),
  ]
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .slice(0, take);
}

/** Resolve one contact-book id within this business. Ids of other businesses (or malformed ids) → null. */
export async function getContact(
  db: ContactsDb,
  businessId: string,
  id: string,
): Promise<BusinessContact | null> {
  const parsed = parseContactId(id);
  if (!businessId || !parsed) return null;
  const where = { id: parsed.rowId, businessId };
  if (parsed.kind === 'contact') {
    const row = await db.contact.findFirst({ where, select: contactSelect });
    return row ? serializeContact(row) : null;
  }
  if (parsed.kind === 'customer') {
    const row = await db.customer.findFirst({ where, select: customerSelect });
    return row ? serializePerson('customer', row) : null;
  }
  const row = await db.staff.findFirst({ where, select: staffSelect });
  return row ? serializePerson('staff', row) : null;
}

/** Who in this business's book already has this number (contact, customer or staff)? */
export async function findByPhone(
  db: ContactsDb,
  businessId: string,
  e164: string,
  excludeContactRowId?: string,
): Promise<BusinessContact | null> {
  const phone = { in: storedVariants(e164) };
  const [contact, customer, staff] = await Promise.all([
    db.contact.findFirst({
      where: { businessId, phone, ...(excludeContactRowId ? { id: { not: excludeContactRowId } } : {}) },
      select: contactSelect,
    }),
    db.customer.findFirst({ where: { businessId, phone }, select: customerSelect }),
    db.staff.findFirst({ where: { businessId, phone }, select: staffSelect }),
  ]);
  if (customer) return serializePerson('customer', customer);
  if (staff) return serializePerson('staff', staff);
  if (contact) return serializeContact(contact);
  return null;
}

// ── writes (Contact rows only; customers and staff are edited through the business module) ──────────────

export interface ContactInput {
  name?: string;
  phone?: string | null;
  email?: string | null;
  label?: string | null;
  notes?: string | null;
}

export interface NormalizedContactPatch {
  name?: string;
  nameKey?: string;
  phone?: string | null;
  email?: string | null;
  label?: string | null;
  notes?: string | null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function optionalText(
  value: string | null | undefined,
  field: string,
  max: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) throw new ContactError('INVALID_ARGUMENT', `${field} is too long (max ${max}).`);
  return text;
}

/** Validate + normalize a create or update payload. Phone becomes E.164; empty strings clear a field. */
export function normalizeContactInput(
  input: ContactInput,
  mode: 'create' | 'update',
): NormalizedContactPatch {
  const out: NormalizedContactPatch = {};
  if (input.name !== undefined || mode === 'create') {
    const name = String(input.name ?? '').trim();
    if (!name) throw new ContactError('INVALID_ARGUMENT', 'A contact needs a name.');
    if (name.length > 120) throw new ContactError('INVALID_ARGUMENT', 'Name is too long (max 120).');
    out.name = name;
    out.nameKey = nameKeyOf(name);
  }
  if (input.phone !== undefined) {
    const raw = optionalText(input.phone, 'Phone', 40);
    if (raw) {
      const parsed = normalizePhone(raw);
      if (!parsed) throw new ContactError('INVALID_ARGUMENT', `"${raw}" is not a valid phone number.`);
      out.phone = parsed.e164;
    } else out.phone = null;
  }
  if (input.email !== undefined) {
    const email = optionalText(input.email, 'Email', 200);
    if (email && !EMAIL.test(email))
      throw new ContactError('INVALID_ARGUMENT', `"${email}" is not a valid email.`);
    out.email = email ? email.toLowerCase() : null;
  }
  const label = optionalText(input.label, 'Label', 60);
  if (label !== undefined) out.label = label;
  const notes = optionalText(input.notes, 'Notes', 2000);
  if (notes !== undefined) out.notes = notes;
  return out;
}

async function assertPhoneFree(
  db: ContactsDb,
  businessId: string,
  phone: string | null | undefined,
  selfRowId?: string,
) {
  if (!phone) return;
  const existing = await findByPhone(db, businessId, phone, selfRowId);
  if (existing)
    throw new ContactError(
      'DUPLICATE',
      `${phone} is already in the contact book as ${existing.kind} "${existing.name}" (${existing.id}).`,
      { existing: existing as unknown as Record<string, unknown> },
    );
}

async function contactRow(db: ContactsDb, businessId: string, id: string) {
  const parsed = parseContactId(id);
  if (parsed && parsed.kind !== 'contact')
    throw new ContactError(
      'READ_ONLY',
      `${parsed.kind === 'customer' ? 'Customers' : 'Staff'} are edited from the ${parsed.kind} record, not the contact book.`,
    );
  // Accept a bare Contact row id too (REST paths).
  const rowId = parsed?.rowId ?? id;
  const row = await db.contact.findFirst({ where: { id: rowId, businessId }, select: contactSelect });
  if (!row) throw new ContactError('NOT_FOUND', 'Contact not found in this business.');
  return row;
}

/** An editable Contact row of this business (customer/staff ids → READ_ONLY, missing → NOT_FOUND). */
export async function getEditableContact(
  db: ContactsDb,
  businessId: string,
  id: string,
): Promise<BusinessContact> {
  return serializeContact(await contactRow(db, businessId, id));
}

/** Validate a new contact without writing it (MCP prepare). */
export async function planContactCreate(db: ContactsDb, businessId: string, input: ContactInput) {
  const data = normalizeContactInput(input, 'create');
  await assertPhoneFree(db, businessId, data.phone);
  return data as NormalizedContactPatch & { name: string; nameKey: string };
}

export async function createContact(
  db: ContactsDb,
  scope: { businessId: string; userId: string },
  input: ContactInput,
): Promise<BusinessContact> {
  const data = await planContactCreate(db, scope.businessId, input);
  const row = await db.contact.create({
    data: {
      businessId: scope.businessId,
      createdBy: scope.userId,
      name: data.name,
      nameKey: data.nameKey,
      phone: data.phone ?? null,
      email: data.email ?? null,
      label: data.label ?? null,
      notes: data.notes ?? null,
    },
    select: contactSelect,
  });
  return serializeContact(row);
}

/** Validate an edit without writing it (MCP prepare). Returns the current contact and the normalized patch. */
export async function planContactUpdate(db: ContactsDb, businessId: string, id: string, input: ContactInput) {
  const current = await contactRow(db, businessId, id);
  const patch = normalizeContactInput(input, 'update');
  if (!Object.keys(patch).length) throw new ContactError('INVALID_ARGUMENT', 'Nothing to change.');
  await assertPhoneFree(db, businessId, patch.phone, current.id);
  return { current: serializeContact(current), patch };
}

export async function updateContact(
  db: ContactsDb,
  businessId: string,
  id: string,
  input: ContactInput,
): Promise<BusinessContact> {
  const { current, patch } = await planContactUpdate(db, businessId, id, input);
  const rowId = parseContactId(current.id)!.rowId;
  // updateMany keeps the businessId filter on the write itself.
  await db.contact.updateMany({ where: { id: rowId, businessId }, data: patch });
  return serializeContact(await contactRow(db, businessId, current.id));
}

export async function deleteContact(
  db: ContactsDb,
  businessId: string,
  id: string,
): Promise<BusinessContact> {
  const row = await contactRow(db, businessId, id);
  await db.contact.deleteMany({ where: { id: row.id, businessId } });
  return serializeContact(row);
}
