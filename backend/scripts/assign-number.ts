/**
 * Assign a phone number the company already rents on Plivo to a user's business. Nothing is bought or
 * re-routed: Plivo is only read (GET /Number/{n}/) to confirm the account owns a voice-enabled number.
 *
 *   bun scripts/assign-number.ts <email> <number> [--compliance <id>] [--days 30] [--dry-run]
 *
 * - Gives the business the `calling` feature (paidThrough = now + days) so number features unlock.
 * - Creates/updates its BusinessPhoneNumber as ACTIVE (one number per business; a number belongs to one business).
 * - `--compliance` (optional) must match the number's Plivo compliance application.
 * Run on a server: `docker compose exec -T app bun scripts/assign-number.ts …` (see .github/workflows/assign-number.yml).
 */
import { parseArgs } from 'node:util';
import { createPrismaClient } from '../lib/prisma';
import { getOwnedNumber, plivoConfig } from '../modules/calling/providers/plivo-numbers';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    compliance: { type: 'string' },
    days: { type: 'string', default: '30' },
    'dry-run': { type: 'boolean', default: false },
  },
});

const [rawEmail, rawNumber] = positionals;
if (!rawEmail || !rawNumber) {
  console.error(
    'usage: bun scripts/assign-number.ts <email> <number> [--compliance <id>] [--days 30] [--dry-run]',
  );
  process.exit(2);
}
const email = rawEmail.trim().toLowerCase();
const digits = rawNumber.replace(/[\s()-]/g, '').replace(/^\+/, '');
if (!/^91[1-9]\d{9}$/.test(digits)) throw new Error(`Not an Indian number in +91 format: ${rawNumber}`);
const e164 = `+${digits}`;
const days = Number(values.days);
if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error('--days must be 1–366.');
const dryRun = values['dry-run'];

const prisma = createPrismaClient(process.env.DATABASE_URL ?? '');
try {
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, businessId: true } });
  if (!user) throw new Error(`${email} has not signed in on this environment yet.`);
  if (!user.businessId) throw new Error(`${email} has no business yet — finish onboarding first.`);
  const business = await prisma.business.findUnique({
    where: { id: user.businessId },
    select: { id: true, name: true },
  });
  if (!business) throw new Error(`Business ${user.businessId} not found.`);

  const owned = await getOwnedNumber(plivoConfig(), e164);
  if (!owned.voiceEnabled) throw new Error(`${e164} is not voice-enabled on Plivo.`);
  if (
    values.compliance &&
    owned.complianceApplicationId?.toLowerCase() !== values.compliance.trim().toLowerCase()
  )
    throw new Error(`${e164} is not registered under compliance ${values.compliance}.`);

  const elsewhere = await prisma.businessPhoneNumber.findUnique({ where: { phoneNumber: owned.number } });
  if (elsewhere && elsewhere.businessId !== business.id)
    throw new Error(`${owned.number} is already assigned to another business (${elsewhere.businessId}).`);

  const plan = { email, business: business.name, businessId: business.id, number: owned.number, days, owned };
  if (dryRun) {
    console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
  } else {
    const paidThrough = new Date(Date.now() + days * 86_400_000);
    const row = await prisma.$transaction(async (tx) => {
      await tx.businessFeature.upsert({
        where: { businessId_featureId: { businessId: business.id, featureId: 'calling' } },
        update: { paidThrough },
        create: { businessId: business.id, featureId: 'calling', paidThrough },
      });
      const fields = {
        phoneNumber: owned.number,
        provider: 'plivo',
        country: 'IN',
        numberType: owned.numberType,
        region: owned.region,
        status: 'ACTIVE',
        monthlyRentalRate: owned.monthlyRentalRate,
        providerAppId: owned.appId,
        activatedAt: new Date(),
      };
      return tx.businessPhoneNumber.upsert({
        where: { businessId: business.id },
        update: fields,
        create: { ...fields, businessId: business.id, purchasedByUserId: user.id },
      });
    });
    console.log(
      JSON.stringify(
        { assigned: true, ...plan, status: row.status, callingPaidThrough: paidThrough },
        null,
        2,
      ),
    );
  }
} finally {
  await prisma.$disconnect();
}
