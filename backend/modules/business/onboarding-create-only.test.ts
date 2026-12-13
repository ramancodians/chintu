import { expect, test } from 'bun:test';
import { postgresTestDatabase } from '../../test/postgres';
import { onboardBusiness } from './onboarding';

test('two simultaneous mobile setup requests create one private workspace', async () => {
  const fixture = await postgresTestDatabase();
  try {
    const db = fixture.prisma;
    const owner = await db.user.create({
      data: { email: 'setup@example.test', passwordHash: 'fixture', isVerified: true },
    });
    const options = { industry: 'general', createOnly: true, publishWebsite: false } as const;
    const attempts = await Promise.allSettled(
      ['First workspace', 'Second workspace'].map(name => onboardBusiness(db, owner.id, { name, ...options })),
    );
    expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(attempt => attempt.status === 'rejected')).toMatchObject({
      reason: { code: 'CONFLICT' },
    });
    const [business, ...extra] = await db.business.findMany({ where: { userId: owner.id } });
    expect(extra).toHaveLength(0);
    expect(business).toBeDefined();
    const [retry] = await Promise.allSettled([onboardBusiness(db, owner.id, { name: 'Retry', ...options })]);
    expect(retry).toMatchObject({ status: 'rejected', reason: { code: 'CONFLICT' } });
    const stored = await db.business.findUniqueOrThrow({ where: { id: business!.id } });
    expect(stored.name).toBe(business!.name);
    const site = await db.businessWebsite.findUniqueOrThrow({ where: { businessId: stored.id } });
    expect(site.published).toBe(false);
  } finally {
    await fixture.close();
  }
}, 60_000);
