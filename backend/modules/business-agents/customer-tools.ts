import { z } from 'zod';
import { businessHermesProfileVersion } from '../../config/business-agents';
import type { PrismaClient } from '../../generated/prisma/client';
import { DEFAULT_TIMEZONE, isValidTimezone } from '../business/time';
import { parseHours, parseServices, type HoursItem } from '../website/content';
import type { BusinessReceptionRoute } from './reception-route';

export interface CustomerReceptionBinding {
  businessId: string;
  /** BusinessPhoneNumber.id selected by the server for the incoming call. */
  phoneNumberId: string;
}

export const customerToolNames = ['get_customer_business_info', 'list_customer_approved_faq'] as const;

type ApprovedAnswer = { question: string; answer: string };
type CustomerBusinessFacts = { name: string; hours: HoursItem[]; serviceNames: string[] };

export interface BusinessReceptionContext extends CustomerBusinessFacts {
  answers: ApprovedAnswer[];
  timezone: string;
  untrustedContent: true;
}

export type CustomerToolResult =
  | {
      ok: true;
      tool: 'get_customer_business_info';
      data: CustomerBusinessFacts;
      untrustedContent: true;
    }
  | {
      ok: true;
      tool: 'list_customer_approved_faq';
      data: { answers: ApprovedAnswer[] };
      untrustedContent: true;
    }
  | {
      ok: false;
      code: 'TOOL_NOT_ALLOWED' | 'INVALID_ARGUMENTS' | 'RECEPTION_UNAVAILABLE' | 'LOOKUP_FAILED';
    };

const noArguments = z.object({}).strict();
const approvedAnswers = z
  .array(
    z
      .object({
        question: z.string().trim().min(1).max(200),
        answer: z.string().trim().min(1).max(1_000),
      })
      .strict(),
  )
  .max(20);

type CustomerReceptionRow = {
  name: string;
  hours: unknown;
  services: unknown;
  approvedAnswers: unknown;
};

function publicBusinessFacts(row: CustomerReceptionRow): CustomerBusinessFacts {
  return {
    name: row.name,
    hours: parseHours(row.hours).slice(0, 14),
    serviceNames: parseServices(row.services)
      .slice(0, 24)
      .map(({ name }) => name),
  };
}

function receptionAnswers(value: unknown): ApprovedAnswer[] {
  const parsed = approvedAnswers.safeParse(value);
  return parsed.success ? parsed.data : [];
}

/** Recheck every route binding and load only the fields admitted to customer prompts. */
export async function loadBusinessReceptionContext(
  db: Pick<PrismaClient, '$queryRaw'>,
  route: BusinessReceptionRoute,
): Promise<BusinessReceptionContext | null> {
  const [row] = await db.$queryRaw<Array<CustomerReceptionRow & { timezone: string | null }>>`
    SELECT business."name", site."hours", site."services", rule."approvedAnswers", settings."timezone"
    FROM "BusinessPhoneNumber" AS rental
    JOIN "Business" AS business ON business."id" = rental."businessId"
    JOIN "User" AS owner ON owner."id" = business."userId" AND owner."isVerified" = TRUE
    JOIN "ReceptionRule" AS rule
      ON rule."businessId" = business."id"
      AND rule."enabled" = TRUE
      AND rule."updatedBy" = business."userId"
      AND rule."version" = ${route.policyVersion}
    JOIN "BusinessAgent" AS agent
      ON agent."businessId" = business."id"
      AND agent."ownerUserId" = business."userId"
      AND agent."profileName" = ${route.profileName}
      AND agent."profileVersion" = ${businessHermesProfileVersion}
      AND agent."generation" = ${route.generation}
      AND (${route.runtimeLeaseToken ?? null}::text IS NULL OR agent."leaseToken" = ${route.runtimeLeaseToken ?? null})
      AND agent."status" = 'READY'
      AND agent."readyAt" IS NOT NULL
    LEFT JOIN "BusinessWebsite" AS site
      ON site."businessId" = business."id"
      AND site."published" = TRUE
      AND btrim(business."publicSlug") <> ''
    LEFT JOIN "BusinessSettings" settings ON settings."businessId" = business."id"
    WHERE rental."id" = ${route.phoneNumberId}
      AND rental."businessId" = ${route.businessId}
      AND rental."status" = 'ACTIVE'
      AND rental."provider" = 'plivo'
      AND business."userId" = ${route.ownerUserId}
      AND business."onboardedAt" IS NOT NULL
  `;
  return row
    ? {
        ...publicBusinessFacts(row),
        answers: receptionAnswers(row.approvedAnswers),
        timezone: row.timezone && isValidTimezone(row.timezone) ? row.timezone : DEFAULT_TIMEZONE,
        untrustedContent: true,
      }
    : null;
}

/**
 * Read public reception content for a trusted call binding. A single database
 * snapshot checks the exact rental, business and enabled policy with the content.
 */
export async function runCustomerTool(
  db: Pick<PrismaClient, '$queryRaw'>,
  binding: CustomerReceptionBinding,
  request: { name: string; args: unknown },
): Promise<CustomerToolResult> {
  if (request.name !== customerToolNames[0] && request.name !== customerToolNames[1])
    return { ok: false, code: 'TOOL_NOT_ALLOWED' };
  if (!noArguments.safeParse(request.args).success) return { ok: false, code: 'INVALID_ARGUMENTS' };

  let row: CustomerReceptionRow | undefined;
  try {
    [row] = await db.$queryRaw<CustomerReceptionRow[]>`
      SELECT business."name", site."hours", site."services", rule."approvedAnswers"
      FROM "BusinessPhoneNumber" AS rental
      JOIN "Business" AS business ON business."id" = rental."businessId"
      JOIN "ReceptionRule" AS rule ON rule."businessId" = business."id" AND rule."enabled" = TRUE
      LEFT JOIN "BusinessWebsite" AS site
        ON site."businessId" = business."id"
        AND site."published" = TRUE
        AND btrim(business."publicSlug") <> ''
      WHERE rental."id" = ${binding.phoneNumberId}
        AND rental."businessId" = ${binding.businessId}
        AND rental."status" = 'ACTIVE'
    `;
  } catch {
    return { ok: false, code: 'LOOKUP_FAILED' };
  }
  if (!row) return { ok: false, code: 'RECEPTION_UNAVAILABLE' };

  if (request.name === 'list_customer_approved_faq') {
    return {
      ok: true,
      tool: request.name,
      data: { answers: receptionAnswers(row.approvedAnswers) },
      untrustedContent: true,
    };
  }
  return {
    ok: true,
    tool: request.name,
    data: publicBusinessFacts(row),
    untrustedContent: true,
  };
}
