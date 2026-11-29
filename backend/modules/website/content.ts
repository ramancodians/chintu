import { z } from 'zod';

/**
 * Website content shapes. Adapted from ../d10/backend/services/sites/content.ts:
 * a business never authors HTML, every field is typed, length-capped and rendered
 * as text by React. Stored JSON is parsed leniently so a malformed row can never
 * take a live site down.
 */

const text = (max: number) => z.string().trim().max(max);
/** Only absolute http(s) URLs: blocks `javascript:` and friends in <img src>. */
const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .url()
  .refine((value) => /^https?:\/\//i.test(value), 'Use an http(s) URL');

export const ServiceItem = z.object({ name: text(120).min(1), description: text(400).optional() });
export const HoursItem = z.object({ days: text(60).min(1), time: text(80) });
export const GalleryItem = z.object({ url: httpUrl, alt: text(200).optional() });

export const ServicesList = z.array(ServiceItem).max(24);
export const HoursList = z.array(HoursItem).max(14);
export const GalleryList = z.array(GalleryItem).max(24);

export type ServiceItem = z.infer<typeof ServiceItem>;
export type HoursItem = z.infer<typeof HoursItem>;
export type GalleryItem = z.infer<typeof GalleryItem>;

const hexColor = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour like #405ce6');

/** PUT /api/website body. Every field optional: only what is sent changes. */
export const UpdateWebsiteBody = z.object({
  published: z.boolean().optional(),
  headline: text(120).nullable().optional(),
  tagline: text(300).nullable().optional(),
  services: ServicesList.optional(),
  hours: HoursList.optional(),
  gallery: GalleryList.optional(),
  // Business identity fields, edited from the same page and stored on Business.
  about: text(4000).nullable().optional(),
  brandColor: hexColor.nullable().optional(),
  publicLogoUrl: httpUrl.nullable().optional(),
});
export type UpdateWebsiteBody = z.infer<typeof UpdateWebsiteBody>;

export const UpdateSlugBody = z.object({ slug: z.string().trim().toLowerCase().min(1).max(64) });

/** Keep whichever items parse; drop the rest. */
function parseList<T>(schema: z.ZodType<T>, value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

export const parseServices = (value: unknown) => parseList(ServiceItem, value);
export const parseHours = (value: unknown) =>
  parseList(HoursItem, value).map((item) => ({
    ...item,
    time: item.time.replace(/(\b\d{1,2}:\d{2}[ \t]*)(am|pm)\b/gi, (_match, time: string, period: string) =>
      time + period.toUpperCase(),
    ),
  }));
export const parseGallery = (value: unknown) => parseList(GalleryItem, value);

/** Business.labels JSON → per-business label overrides (string values only). */
export function parseLabelOverrides(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** Empty strings mean "cleared". */
export function emptyToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return value ? value : null;
}
