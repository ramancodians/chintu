import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma/client';
import { checkRecipient } from '../guardrail/rules';
import { getBusinessContact, searchBusinessContacts } from './index';
import {
  ContactError,
  createContact,
  deleteContact,
  normalizeContactInput,
  parseContactId,
  updateContact,
  type ContactsDb,
} from './service';

// ── pure ─────────────────────────────────────────────────────────────────────

test('parseContactId accepts only kind-prefixed ids', () => {
  expect(parseContactId('customer:abc')).toEqual({ kind: 'customer', rowId: 'abc' });
  expect(parseContactId('contact:x:y')).toEqual({ kind: 'contact', rowId: 'x:y' });
  expect(parseContactId('abc')).toBeNull();
  expect(parseContactId('lead:abc')).toBeNull();
  expect(parseContactId('staff:')).toBeNull();
  expect(parseContactId(':abc')).toBeNull();
});

test('normalizeContactInput stores E.164 and rejects junk', () => {
  expect(normalizeContactInput({ name: ' Ravi Supplies ', phone: '098765 43210' }, 'create')).toMatchObject({
    name: 'Ravi Supplies',
    nameKey: 'ravi supplies',
    phone: '+919876543210',
  });
  expect(() => normalizeContactInput({ name: '' }, 'create')).toThrow(ContactError);
  expect(() => normalizeContactInput({ name: 'A', phone: 'call me' }, 'create')).toThrow(ContactError);
  expect(() => normalizeContactInput({ name: 'A', email: 'nope' }, 'create')).toThrow(ContactError);
  expect(normalizeContactInput({ phone: '' }, 'update')).toEqual({ phone: null });
});

// ── tenancy with an in-memory Prisma stand-in (always runs) ──────────────────

type Row = Record<string, unknown> & { id: string; businessId: string };

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Record<string, unknown>[]).some((w) => matches(row, w));
    const value = row[key];
    if (cond && typeof cond === 'object') {
      const c = cond as { in?: unknown[]; contains?: string; not?: unknown; mode?: string };
      if (c.in) return c.in.includes(value);
      if (c.not !== undefined) return value !== c.not;
      if (c.contains !== undefined)
        return typeof value === 'string' && value.toLowerCase().includes(c.contains.toLowerCase());
      return true;
    }
    return value === cond;
  });
}

function table(rows: Row[]) {
  let seq = 0;
  return {
    rows,
    async findMany({ where, take }: { where: Record<string, unknown>; take?: number }) {
      return rows.filter((r) => matches(r, where)).slice(0, take ?? rows.length);
    },
    async findFirst({ where }: { where: Record<string, unknown> }) {
      return rows.find((r) => matches(r, where)) ?? null;
    },
    async create({ data }: { data: Row }) {
      const row = { ...data, id: `new${++seq}` };
      rows.push(row);
      return row;
    },
    async updateMany({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    async deleteMany({ where }: { where: Record<string, unknown> }) {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, where)) rows.splice(i, 1);
      return { count: before - rows.length };
    },
  };
}

const A = 'bizA';
const B = 'bizB';
const fake = {
  contact: table([
    {
      id: 'ca',
      businessId: A,
      name: 'Ravi Supplies',
      phone: '+919800000001',
      email: null,
      label: 'supplier',
      notes: null,
    },
    {
      id: 'cb',
      businessId: B,
      name: 'Ravi Secret',
      phone: '+919800000002',
      email: null,
      label: null,
      notes: null,
    },
  ]),
  customer: table([
    {
      id: 'ua',
      businessId: A,
      name: 'Asha',
      phone: '+919800000003',
      email: null,
      notes: null,
      status: 'ACTIVE',
    },
    {
      id: 'ub',
      businessId: B,
      name: 'Bina',
      phone: '+919800000004',
      email: null,
      notes: 'vip',
      status: 'ACTIVE',
    },
  ]),
  staff: table([
    { id: 'sa', businessId: A, name: 'Arjun', phone: '9800000005', email: null, active: true },
    { id: 'sb', businessId: B, name: 'Bhanu', phone: '+919800000006', email: null, active: true },
  ]),
};
const db = fake as unknown as PrismaClient;

describe('tenancy (in-memory)', () => {
  test('search never returns another business’s entries', async () => {
    const ravi = await searchBusinessContacts(db, A, 'ravi');
    expect(ravi.map((c) => c.id)).toEqual(['contact:ca']);
    const all = await searchBusinessContacts(db, A, '', 50);
    expect(all.map((c) => c.id).sort()).toEqual(['contact:ca', 'customer:ua', 'staff:sa']);
    expect(await searchBusinessContacts(db, A, '9800000004')).toEqual([]);
    expect(await searchBusinessContacts(db, '', 'ravi')).toEqual([]);
  });

  test('phone fragments match and staff phones come back as E.164', async () => {
    const [arjun] = await searchBusinessContacts(db, A, '98000 00005');
    expect(arjun).toMatchObject({ id: 'staff:sa', kind: 'staff', phone: '+919800000005' });
  });

  test('get never resolves another business’s id, of any kind', async () => {
    expect(await getBusinessContact(db, A, 'contact:ca')).toMatchObject({ name: 'Ravi Supplies' });
    for (const id of ['contact:cb', 'customer:ub', 'staff:sb', 'cb', 'ub']) {
      expect(await getBusinessContact(db, A, id)).toBeNull();
    }
  });

  test('writes cannot touch another business or customer/staff rows', async () => {
    await expect(updateContact(db as ContactsDb, A, 'contact:cb', { name: 'x' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(deleteContact(db as ContactsDb, A, 'contact:cb')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(updateContact(db as ContactsDb, A, 'customer:ua', { name: 'x' })).rejects.toMatchObject({
      code: 'READ_ONLY',
    });
    expect(fake.contact.rows.find((r) => r.id === 'cb')?.name).toBe('Ravi Secret');
  });

  test('add rejects a number already in this business, allows the same number in another', async () => {
    const scope = { businessId: A, userId: 'u1' };
    await expect(
      createContact(db as ContactsDb, scope, { name: 'Dup', phone: '9800000003' }),
    ).rejects.toMatchObject({
      code: 'DUPLICATE',
    });
    const created = await createContact(db as ContactsDb, scope, {
      name: 'Mom',
      phone: '9800000004',
      label: 'family',
    });
    expect(created).toMatchObject({ kind: 'contact', phone: '+919800000004', label: 'family' });
    expect(await getBusinessContact(db, B, created.id)).toBeNull();
  });
});

// ── Postgres (needs CHINTU_TEST_DATABASE_URL) ───────────────────────────────

const hasDb = Boolean(process.env.CHINTU_TEST_DATABASE_URL);

describe.skipIf(!hasDb)('contact book on Postgres', () => {
  let fixture: Awaited<ReturnType<typeof import('../../test/postgres').postgresTestDatabase>>;
  let prisma: PrismaClient;
  let bizA: string;
  let bizB: string;
  let userA: string;

  beforeAll(async () => {
    const { postgresTestDatabase } = await import('../../test/postgres');
    fixture = await postgresTestDatabase();
    prisma = fixture.prisma as unknown as PrismaClient;
    const mk = async (name: string) => {
      const user = await prisma.user.create({
        data: { email: `${name}@example.test`, passwordHash: 'test', isVerified: true },
      });
      const business = await prisma.business.create({
        data: { name, userId: user.id, address: '1 Main St' },
      });
      return { userId: user.id, businessId: business.id };
    };
    const a = await mk('contacts-a');
    const b = await mk('contacts-b');
    bizA = a.businessId;
    bizB = b.businessId;
    userA = a.userId;
  });
  afterAll(async () => {
    await fixture?.close();
  });

  test('A cannot search, resolve or edit B’s contacts; guardrail knows only own contacts', async () => {
    const own = await createContact(
      prisma,
      { businessId: bizA, userId: userA },
      { name: 'Supplier A', phone: '+919811111111' },
    );
    const other = await createContact(
      prisma,
      { businessId: bizB, userId: 'b' },
      { name: 'Supplier B', phone: '+919822222222' },
    );
    await prisma.customer.create({
      data: {
        businessId: bizB,
        customerNumber: 1,
        name: 'Cust B',
        nameKey: 'cust b',
        phone: '+919833333333',
        createdBy: 'b',
      },
    });

    expect((await searchBusinessContacts(prisma, bizA, 'supplier')).map((c) => c.id)).toEqual([own.id]);
    expect(await searchBusinessContacts(prisma, bizA, '9822222222')).toEqual([]);
    expect(await searchBusinessContacts(prisma, bizA, 'cust')).toEqual([]);
    expect(await getBusinessContact(prisma, bizA, other.id)).toBeNull();
    await expect(updateContact(prisma, bizA, other.id, { name: 'pwned' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    const known = await checkRecipient(prisma, bizA, '9811111111');
    expect(known).toMatchObject({ known: true, kind: 'contact', team: false });
    expect(await checkRecipient(prisma, bizA, '+919822222222')).toMatchObject({
      known: false,
      kind: 'unknown',
    });
    expect(await checkRecipient(prisma, bizA, '+919833333333')).toMatchObject({ known: false });
  });
});
