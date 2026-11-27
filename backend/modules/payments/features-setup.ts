/**
 * Post-checkout setup: every paid feature has one setup step the owner goes through after paying
 * (onboarding `?setup=`). `setupStatus` lists the business's active features in catalogue order with
 * whether their step is done; `completeSetup` checks the feature is really ready before marking it done.
 *
 *   calling          an active company number, or the customer's own KYC request submitted for review
 *   whatsapp         a WhatsApp Web session or a Meta WhatsApp Business account is connected
 *   website          the site has an address and is published
 *   google_business  a Google Business Profile location is paired
 *   social_content   a brand kit is saved
 *   accountant       GST number saved, or the owner confirmed the business has none
 */
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { FEATURES, isFeatureId, type FeatureId } from '../../../shared/features';
import { getBrandKit } from '../image-maker';
import { isCompanyNumberBusiness } from '../calling/numbers.config';
import { completeFeatureSetup } from './features';
import { PaymentsError } from './service';

export interface FeatureSetupItem {
  id: FeatureId;
  setupCompleted: boolean;
  /** The underlying connection exists right now (may be true before the owner pressed Done). */
  ready: boolean;
}

async function isReady(prisma: PrismaClient, businessId: string, id: FeatureId): Promise<boolean> {
  switch (id) {
    case 'calling': {
      const number = await prisma.businessPhoneNumber.findUnique({
        where: { businessId },
        select: { status: true },
      });
      if (number?.status === 'ACTIVE') return true;
      if (isCompanyNumberBusiness(businessId)) return false;
      return !!(await prisma.callingSetupRequest.findUnique({ where: { businessId }, select: { id: true } }));
    }
    case 'whatsapp': {
      const [web, account] = await Promise.all([
        prisma.whatsAppWebSession.findFirst({
          where: { businessId, status: 'CONNECTED' },
          select: { id: true },
        }),
        prisma.whatsAppAccount.findFirst({
          where: { businessId, status: 'CONNECTED' },
          select: { id: true },
        }),
      ]);
      return !!web || !!account;
    }
    case 'website': {
      const [business, site] = await Promise.all([
        prisma.business.findUnique({ where: { id: businessId }, select: { publicSlug: true } }),
        prisma.businessWebsite.findUnique({ where: { businessId }, select: { published: true } }),
      ]);
      return !!business?.publicSlug && !!site?.published;
    }
    case 'google_business':
      return !!(await prisma.googlePresenceBinding.findUnique({
        where: { businessId },
        select: { businessId: true },
      }));
    case 'social_content':
      return !!(await getBrandKit(businessId));
    case 'accountant': {
      const business = await prisma.business.findUnique({
        where: { id: businessId },
        select: { taxNumber: true },
      });
      return !!business?.taxNumber;
    }
    default:
      return false;
  }
}

export async function setupStatus(prisma: PrismaClient, businessId: string): Promise<FeatureSetupItem[]> {
  const rows = await prisma.businessFeature.findMany({
    where: { businessId, paidThrough: { gt: new Date() } },
    select: { featureId: true, setupCompletedAt: true },
  });
  const byId = new Map(rows.map((r) => [r.featureId, r]));
  const items: FeatureSetupItem[] = [];
  for (const feature of FEATURES) {
    const row = byId.get(feature.id);
    if (!row || feature.comingSoon) continue;
    const ready = await isReady(prisma, businessId, feature.id);
    items.push({
      id: feature.id,
      setupCompleted:
        !!row.setupCompletedAt && (feature.id !== 'calling' || !isCompanyNumberBusiness(businessId) || ready),
      ready,
    });
  }
  return items;
}

const accountantBody = z
  .object({
    taxNumber: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Enter a valid 15-character GSTIN')
      .optional(),
    registrationNumber: z.string().trim().max(60).optional(),
    noGst: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.taxNumber || b.noGst, { message: 'Enter your GSTIN or confirm you have none' });

export async function completeSetup(
  prisma: PrismaClient,
  businessId: string,
  featureId: string,
  body: unknown,
) {
  if (!isFeatureId(featureId)) throw new PaymentsError(404, 'Unknown feature');
  const active = await prisma.businessFeature.findUnique({
    where: { businessId_featureId: { businessId, featureId } },
    select: { paidThrough: true },
  });
  if (!active || active.paidThrough <= new Date()) throw new PaymentsError(402, 'This feature is not active');

  if (featureId === 'accountant') {
    const parsed = accountantBody.safeParse(body ?? {});
    if (!parsed.success) throw new PaymentsError(400, parsed.error.issues[0]?.message ?? 'Invalid details');
    await prisma.business.update({
      where: { id: businessId },
      data: {
        ...(parsed.data.taxNumber ? { taxNumber: parsed.data.taxNumber } : {}),
        ...(parsed.data.registrationNumber ? { registrationNumber: parsed.data.registrationNumber } : {}),
      },
    });
  } else if (!(await isReady(prisma, businessId, featureId))) {
    const pending: Record<string, string> = {
      calling: isCompanyNumberBusiness(businessId)
        ? 'Choose and activate your business number first.'
        : 'Submit your KYC documents first.',
      whatsapp: 'Connect WhatsApp first.',
      website: 'Publish your website first.',
      google_business: 'Connect your Google Business Profile first.',
      social_content: 'Save your brand kit first.',
    };
    throw new PaymentsError(409, pending[featureId] ?? 'Finish this setup first.');
  }
  await completeFeatureSetup(prisma, businessId, featureId);
  return setupStatus(prisma, businessId);
}
