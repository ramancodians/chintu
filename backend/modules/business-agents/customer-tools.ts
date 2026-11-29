import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client';
import { parseHours, parseServices, type HoursItem } from '../website/content';

export interface CustomerReceptionBinding {
  businessId: string;
  /** BusinessPhoneNumber.id selected by the server for the incoming call. */
  phoneNumberId: string;
}

export const customerToolNames = ['get_customer_business_info', 'list_customer_approved_faq'] as const;

type ApprovedAnswer = { question: string; answer: string };

export type CustomerToolResult =
  | {
      ok: true;
      tool: 'get_customer_business_info';
      data: { name: string; hours: HoursItem[]; serviceNames: string[] };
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
    const parsed = approvedAnswers.safeParse(row.approvedAnswers);
    return {
      ok: true,
      tool: request.name,
      data: { answers: parsed.success ? parsed.data : [] },
      untrustedContent: true,
    };
  }
  return {
    ok: true,
    tool: request.name,
    data: {
      name: row.name,
      hours: parseHours(row.hours).slice(0, 14),
      serviceNames: parseServices(row.services)
        .slice(0, 24)
        .map(({ name }) => name),
    },
    untrustedContent: true,
  };
}
