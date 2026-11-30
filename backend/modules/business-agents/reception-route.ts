import { z } from 'zod';
import { businessHermesProfileVersion } from '../../config/business-agents';
import type { PrismaClient } from '../../generated/prisma/client';
import { DEFAULT_TIMEZONE, isoWeekdayOf, isValidTimezone, localDateOf, zonedParts } from '../business/time';
import type { CustomerReceptionBinding } from './customer-tools';

export interface BusinessReceptionRoute extends CustomerReceptionBinding {
  ownerUserId: string;
  profileName: string;
  generation: number;
  policyVersion: number;
  runtimeLeaseToken?: string;
}

const receptionHours = z
  .array(
    z
      .object({
        weekday: z.number().int().min(1).max(7),
        opens_minute: z.number().int().min(0).max(1439),
        closes_minute: z.number().int().min(1).max(1440),
      })
      .strict()
      .refine((window) => window.opens_minute < window.closes_minute),
  )
  .min(1)
  .max(21);

/**
 * Select from the trusted rental row, never from the caller's number or a model-supplied business.
 * Capture the current ownership, profile generation and policy revision for subsequent checks.
 */
export async function selectBusinessReception(
  db: Pick<PrismaClient, '$queryRaw'>,
  binding: CustomerReceptionBinding,
  at: Date,
  { requireReady = true }: { requireReady?: boolean } = {},
): Promise<BusinessReceptionRoute | null> {
  const [row] = await db.$queryRaw<
    Array<BusinessReceptionRoute & { mode: string; localHours: unknown; timezone: string | null }>
  >`
    SELECT rental."businessId", rental."id" AS "phoneNumberId", business."userId" AS "ownerUserId",
           agent."profileName", agent."generation", rule."version" AS "policyVersion",
           rule."mode", rule."localHours", settings."timezone"
    FROM "BusinessPhoneNumber" rental
    JOIN "Business" business ON business."id" = rental."businessId"
    JOIN "User" owner ON owner."id" = business."userId" AND owner."isVerified"
    JOIN "BusinessAgent" agent ON agent."businessId" = business."id"
      AND agent."ownerUserId" = business."userId"
      AND agent."profileVersion" = ${businessHermesProfileVersion}
      AND (NOT ${requireReady} OR (agent."status" = 'READY' AND agent."readyAt" IS NOT NULL))
    JOIN "ReceptionRule" rule ON rule."businessId" = business."id"
      AND rule."enabled" AND rule."updatedBy" = business."userId"
    LEFT JOIN "BusinessSettings" settings ON settings."businessId" = business."id"
    WHERE rental."id" = ${binding.phoneNumberId}
      AND rental."businessId" = ${binding.businessId}
      AND rental."status" = 'ACTIVE' AND rental."provider" = 'plivo'
      AND business."onboardedAt" IS NOT NULL
  `;
  if (!row) return null;
  const { mode, localHours, timezone, ...route } = row;
  if (mode === 'ALWAYS') return route;
  if (mode !== 'AFTER_HOURS' || (timezone !== null && !isValidTimezone(timezone))) return null;

  const hours = receptionHours.safeParse(localHours);
  if (!hours.success) return null;
  const zone = timezone ?? DEFAULT_TIMEZONE;
  const weekday = isoWeekdayOf(localDateOf(at, zone));
  const parts = zonedParts(at, zone);
  const minute = parts.hour * 60 + parts.minute;
  const open = hours.data.some(
    (window) => window.weekday === weekday && minute >= window.opens_minute && minute < window.closes_minute,
  );
  return open ? null : route;
}
