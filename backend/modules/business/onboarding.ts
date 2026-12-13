/**
 * "Business MCP in 5 minutes": profile + one-shot onboarding from an industry template
 * (docs/GENERIC_PLATFORM.md → Onboarding contract). Onboarding creates or updates the caller's own business,
 * its settings and weekly hours, services, the owner as first staff member, and an auto-slugged website,
 * all in one transaction. Re-running it is safe: it updates the business and only fills what is missing.
 */
import {
  getIndustry,
  resolveLabels,
  type IndustryLabels,
  type TemplateHoursWindow,
  type TemplateService,
} from '../../../shared/industries';
import { formatWallClockMinute } from '../../../shared/india-time';
import type { PrismaClient } from '../../lib/prisma';
import { queueBusinessAgent } from '../business-agents/provisioning';
import { getAppDomain, isClaimableSlug, siteUrlFor } from '../website/tenant';
import { BusinessError, type BusinessDb } from './errors';
import { writeBusinessHours } from './hours';
import { DEFAULT_CURRENCY } from './services';
import { createStaff, nameKey } from './staff';
import { DEFAULT_TIMEZONE, isValidTimezone } from './time';

// ---- slugs ---------------------------------------------------------------------------------------------

const SLUG_MAX = 16;

/** Lowercase ASCII letters/digits with single hyphens, at most `max` chars, no edge hyphens. */
export function slugify(name: string, max = SLUG_MAX): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
}

/** First claimable, unused slug derived from the name: base, base-2, base-3… */
export async function generateUniqueSlug(db: BusinessDb, name: string, exceptBusinessId?: string) {
  let base = slugify(name);
  if (base.length < 3) base = slugify(`${base} business`.trim());
  const taken = async (slug: string) =>
    !!(await db.business.findFirst({
      where: { publicSlug: slug, ...(exceptBusinessId ? { id: { not: exceptBusinessId } } : {}) },
      select: { id: true },
    }));
  for (let n = 1; n <= 200; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const candidate = `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/g, '')}${suffix}`;
    if (isClaimableSlug(candidate) && !(await taken(candidate))) return candidate;
  }
  for (;;) {
    const candidate = `biz-${Math.random().toString(36).slice(2, 10)}`;
    if (!(await taken(candidate))) return candidate;
  }
}

/** Public site URL. Dev without a configured host → `http://<slug>.lvh.me:6173`. */
export function websiteUrlFor(slug: string, env: NodeJS.ProcessEnv = process.env): string {
  return siteUrlFor(slug, getAppDomain(env));
}

// ---- website copy helpers ------------------------------------------------------------------------------

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Group consecutive days with identical windows, using AM/PM labels for each local time. */
export function describeWeeklyHours(windows: TemplateHoursWindow[]) {
  const byDay = new Map<number, string>();
  for (let day = 1; day <= 7; day += 1) {
    const time = windows
      .filter((w) => w.isoWeekday === day)
      .sort((a, b) => a.startMinute - b.startMinute)
      .map((w) => `${formatWallClockMinute(w.startMinute)} – ${formatWallClockMinute(w.endMinute)}`)
      .join(', ');
    if (time) byDay.set(day, time);
  }
  const rows: { days: string; time: string }[] = [];
  let day = 1;
  while (day <= 7) {
    const time = byDay.get(day);
    if (!time) {
      day += 1;
      continue;
    }
    let end = day;
    while (end < 7 && byDay.get(end + 1) === time) end += 1;
    rows.push({
      days: end === day ? DAY_NAMES[day - 1]! : `${DAY_NAMES[day - 1]} – ${DAY_NAMES[end - 1]}`,
      time,
    });
    day = end + 1;
  }
  return rows;
}

// ---- profile -------------------------------------------------------------------------------------------

function labelOverrides(value: unknown): Partial<IndustryLabels> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Partial<IndustryLabels>)
    : null;
}

/** The caller's own business (primary if they own it, else their first owned one). */
async function ownedBusinessId(db: BusinessDb, userId: string): Promise<string | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { businessId: true, business: { select: { userId: true } } },
  });
  if (user?.businessId && user.business?.userId === userId) return user.businessId;
  const owned = await db.business.findFirst({
    where: { userId },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });
  return owned?.id ?? null;
}

export async function getBusinessProfile(db: BusinessDb, userId: string) {
  const user = await db.user.findUnique({ where: { id: userId }, select: { businessId: true } });
  if (!user) throw new BusinessError('NOT_FOUND', 'User not found.');
  const businessId = user.businessId ?? (await ownedBusinessId(db, userId));
  const business = businessId ? await db.business.findUnique({ where: { id: businessId } }) : null;
  const industryId = business?.industry ?? getIndustry(null).id;
  const template = getIndustry(industryId);
  const labels = resolveLabels(industryId, labelOverrides(business?.labels));
  if (!business)
    return {
      business: null,
      industry: industryId,
      labels,
      modules: template.modules,
      checklist: {
        profile: false,
        hours: false,
        services: false,
        staff: false,
        website: false,
        assistantConnected: false,
      },
    };
  const now = new Date();
  const [settings, services, staff, website, grant] = await Promise.all([
    db.businessSettings.findUnique({
      where: { businessId: business.id },
      select: { timezone: true, hoursConfiguredAt: true, _count: { select: { weeklyHours: true } } },
    }),
    db.service.count({ where: { businessId: business.id, active: true } }),
    db.staff.count({ where: { businessId: business.id, active: true } }),
    db.businessWebsite.findUnique({ where: { businessId: business.id }, select: { published: true } }),
    db.mcpGrant.findFirst({
      where: { businessId: business.id, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true },
    }),
  ]);
  return {
    business: {
      id: business.id,
      name: business.name,
      industry: business.industry,
      slug: business.publicSlug,
      phone: business.phone,
      address: business.address,
      timezone: settings && isValidTimezone(settings.timezone) ? settings.timezone : DEFAULT_TIMEZONE,
      onboardedAt: business.onboardedAt?.toISOString() ?? null,
    },
    industry: industryId,
    labels,
    modules: template.modules,
    checklist: {
      profile: !!business.onboardedAt,
      hours: !!settings?.hoursConfiguredAt && settings._count.weeklyHours > 0,
      services: services > 0,
      staff: staff > 0,
      website: !!website?.published && !!business.publicSlug,
      assistantConnected: !!grant,
    },
  };
}

// ---- onboarding ----------------------------------------------------------------------------------------

export interface OnboardingInput {
  createOnly?: true;
  name: string;
  industry: string;
  phone?: string | null;
  address?: string | null;
  /** Google Place ID picked in onboarding (links the business-profiler profile and knowledge base). */
  placeId?: string | null;
  website?: string | null;
  email?: string | null;
  timezone?: string;
  hours?: TemplateHoursWindow[];
  services?: TemplateService[];
  publishWebsite?: boolean;
}

/**
 * Create (or update) the caller's business from its industry template. One transaction; idempotent:
 * an existing business keeps its slug, staff, customised website and services (missing services are added).
 * Hours are (re)written only when `hours` is passed or hours were never configured.
 */
export async function onboardBusiness(prisma: PrismaClient, userId: string, input: OnboardingInput) {
  const template = getIndustry(input.industry);
  if (template.id !== input.industry)
    throw new BusinessError('INVALID_ARGUMENT', 'Unknown industry template.');
  if (input.timezone !== undefined && !isValidTimezone(input.timezone))
    throw new BusinessError('INVALID_ARGUMENT', 'Choose a valid IANA timezone, e.g. Asia/Kolkata.');
  const name = input.name.trim();
  if (!name) throw new BusinessError('INVALID_ARGUMENT', 'Business name is required.');
  const actor = `user:${userId}`;

  await prisma.$transaction(async (tx) => {
    // Serialize repeat onboarding for the same owner before resolving the primary business.
    const [user] = await tx.$queryRaw<
      Array<{ email: string; firstName: string | null; lastName: string | null; isVerified: boolean; businessId: string | null }>
    >`
      SELECT "email", "firstName", "lastName", "isVerified", "businessId"
      FROM "User"
      WHERE "id" = ${userId}
      FOR UPDATE
    `;
    if (!user) throw new BusinessError('NOT_FOUND', 'User not found.');
    const now = new Date();

    // 1. Business
    const existingId = await ownedBusinessId(tx, userId);
    if (input.createOnly && (existingId || user.businessId))
      throw new BusinessError('CONFLICT', 'A workspace is already available. Refresh the workspace list.');
    const contact = {
      ...(input.phone !== undefined ? { phone: input.phone?.trim() || null } : {}),
      ...(input.address !== undefined ? { address: input.address?.trim() || null } : {}),
      ...(input.placeId ? { placeId: input.placeId.trim() } : {}),
    };
    // Website and email only fill blanks: a value the owner already saved wins over public data.
    const blanks = async (id: string | null) => {
      const current = id
        ? await tx.business.findUnique({ where: { id }, select: { website: true, email: true } })
        : null;
      return {
        ...(input.website?.trim() && !current?.website ? { website: input.website.trim() } : {}),
        ...(input.email?.trim() && !current?.email ? { email: input.email.trim() } : {}),
      };
    };
    let business = existingId
      ? await tx.business.update({
          where: { id: existingId },
          data: { name, industry: template.id, ...contact, ...(await blanks(existingId)) },
        })
      : await tx.business.create({
          data: {
            userId,
            name,
            industry: template.id,
            about: template.website.about,
            ...contact,
            ...(await blanks(null)),
          },
        });
    if (!business.publicSlug)
      business = await tx.business.update({
        where: { id: business.id },
        data: { publicSlug: await generateUniqueSlug(tx, name, business.id) },
      });
    if (!business.about)
      business = await tx.business.update({
        where: { id: business.id },
        data: { about: template.website.about },
      });
    await tx.user.update({ where: { id: userId }, data: { businessId: business.id } });

    // 2. Settings + weekly hours
    const settings = await tx.businessSettings.findUnique({ where: { businessId: business.id } });
    const timezone =
      input.timezone?.trim() ??
      (settings && isValidTimezone(settings.timezone) ? settings.timezone : DEFAULT_TIMEZONE);
    if (!settings)
      await tx.businessSettings.create({
        data: { businessId: business.id, timezone, slotMinutes: template.slotMinutes, updatedBy: actor },
      });
    if (input.hours || !settings?.hoursConfiguredAt)
      await writeBusinessHours(tx, business.id, actor, {
        timezone,
        slotDurationMinutes: settings?.slotMinutes ?? template.slotMinutes,
        bookingLeadMinutes: settings?.bookingLeadMinutes ?? 60,
        bookingHorizonDays: settings?.bookingHorizonDays ?? 90,
        days: (input.hours ?? template.hours).map(({ isoWeekday, startMinute, endMinute }) => ({
          isoWeekday,
          startMinute,
          endMinute,
        })),
      });
    else if (input.timezone && settings.timezone !== timezone)
      await tx.businessSettings.update({
        where: { businessId: business.id },
        data: { timezone, updatedBy: actor },
      });

    // 3. Services (add missing by name; never removes or overwrites)
    const services = input.services ?? template.services;
    const existingServices = await tx.service.findMany({
      where: { businessId: business.id },
      select: { nameKey: true },
    });
    if (input.services || !existingServices.length) {
      const have = new Set(existingServices.map((row) => row.nameKey));
      let order = existingServices.length;
      for (const service of services) {
        const key = nameKey(service.name);
        if (!key || have.has(key)) continue;
        have.add(key);
        await tx.service.create({
          data: {
            businessId: business.id,
            name: service.name.trim(),
            nameKey: key,
            description: service.description?.trim() || null,
            durationMinutes: service.durationMinutes,
            priceAmount: service.priceAmount ?? null,
            currency: DEFAULT_CURRENCY,
            sortOrder: order++,
          },
        });
      }
    }

    // 4. Owner as first staff member
    if (!(await tx.staff.count({ where: { businessId: business.id } }))) {
      const ownerName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email;
      await createStaff(tx, business.id, actor, { name: ownerName, email: user.email });
    }

    // 5. Website
    const website = await tx.businessWebsite.findUnique({ where: { businessId: business.id } });
    if (!website) {
      const published = input.publishWebsite !== false;
      await tx.businessWebsite.create({
        data: {
          businessId: business.id,
          headline: template.website.headline,
          tagline: template.website.tagline,
          services: services.map((s) => ({
            name: s.name,
            ...(s.description ? { description: s.description } : {}),
          })),
          hours: describeWeeklyHours(input.hours ?? template.hours),
          published,
          publishedAt: published ? now : null,
        },
      });
    } else if (input.publishWebsite !== undefined && website.published !== input.publishWebsite) {
      await tx.businessWebsite.update({
        where: { businessId: business.id },
        data: {
          published: input.publishWebsite,
          ...(input.publishWebsite ? { publishedAt: website.publishedAt ?? now } : {}),
        },
      });
    }

    if (!business.onboardedAt)
      await tx.business.update({ where: { id: business.id }, data: { onboardedAt: now } });
    if (user.isVerified) await queueBusinessAgent(tx, business.id, userId);
  });

  const profile = await getBusinessProfile(prisma, userId);
  const slug = profile.business?.slug ?? null;
  return { profile, website: { slug, url: slug ? websiteUrlFor(slug) : null } };
}
