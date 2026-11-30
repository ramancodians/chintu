import type { PrismaClient } from '../../generated/prisma/client';
import { getIndustry, resolveLabels, type IndustryLabels } from '../../../shared/industries';

export interface SystemPromptBusiness {
  name: string;
  industry?: string | null;
  labels?: unknown;
}

const displayTimeInstruction =
  'Show times using a 12-hour clock with AM and PM. Default to Indian Standard Time (IST) unless a time zone is specified.';

/** Shown when no business is known (e.g. a user who has not finished onboarding). */
export const GENERIC_SYSTEM_PROMPT =
  'You are a helpful assistant for a service business. Be concise, accurate and friendly. ' +
  'If you do not know something, say so instead of guessing. ' + displayTimeInstruction;

function labelOverrides(value: unknown): Partial<IndustryLabels> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, v]) => typeof v === 'string'),
  ) as Partial<IndustryLabels>;
}

/** Default system prompt in the business's own words (industry template labels + overrides). */
export function buildSystemPrompt(business: SystemPromptBusiness | null | undefined): string {
  if (!business) return GENERIC_SYSTEM_PROMPT;
  const industry = getIndustry(business.industry);
  const labels = resolveLabels(industry.id, labelOverrides(business.labels));
  const kind = industry.id === 'general' ? 'service business' : industry.name.toLowerCase();
  return [
    `You are the assistant for ${business.name}, a ${kind}.`,
    `Help the team with ${labels.customers.toLowerCase()}, ${labels.bookings.toLowerCase()}, ` +
      `${labels.services.toLowerCase()}, messages and payments.`,
    `Use the business's own words: say "${labels.customer.toLowerCase()}" for a customer, ` +
      `"${labels.staff.toLowerCase()}" for a team member and "${labels.booking.toLowerCase()}" for a booking.`,
    'Be concise, accurate and friendly. If you do not know something, say so instead of guessing.',
    displayTimeInstruction,
  ].join(' ');
}

/**
 * Per-business prompt addenda (e.g. the Self-Improving Agent's `skills/SKILLS.md`), registered from backend/index.ts
 * so the ai module never imports another module's internals. A failing addendum is skipped.
 */
type PromptAddendum = (businessId: string) => Promise<string | null>;
const promptAddenda: PromptAddendum[] = [];
export function registerSystemPromptAddendum(addendum: PromptAddendum) {
  promptAddenda.push(addendum);
}

/** Loads the business and builds its default prompt; falls back to the generic prompt. */
export async function loadSystemPrompt(prisma: PrismaClient, businessId: string | null | undefined) {
  if (!businessId) return GENERIC_SYSTEM_PROMPT;
  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: { name: true, industry: true, labels: true },
  });
  const base = buildSystemPrompt(business);
  if (!business || !promptAddenda.length) return base;
  const extras = await Promise.all(promptAddenda.map((addendum) => addendum(businessId).catch(() => null)));
  return [base, ...extras.filter((text): text is string => !!text)].join('\n\n');
}
