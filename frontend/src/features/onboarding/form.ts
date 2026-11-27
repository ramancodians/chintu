import type { IndustryTemplate, TemplateHoursWindow, TemplateService } from '@shared/industries';

export const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export interface DayHours {
  isoWeekday: number;
  open: boolean;
  /** "HH:MM" */
  start: string;
  end: string;
}

export interface ServiceRow {
  key: string;
  name: string;
  durationMinutes: string;
  /** Rupees as typed; empty = price on request. */
  price: string;
}

/** The Google place picked on step 1 (Places API (New)). */
export interface SelectedPlace {
  id: string;
  name: string;
  address: string;
}

export interface OnboardingForm {
  /** Set once a Google suggestion is picked. */
  place: SelectedPlace | null;
  /** Continue without a Google match (also covers an existing business revisiting step 1). */
  manual: boolean;
  name: string;
  industry: string;
  phone: string;
  address: string;
  /** Filled from the business profile (not shown); sent so blanks on the business get filled. */
  website: string;
  email: string;
  /** Opening hours from Google (business profile). When set, they are saved instead of the template hours. */
  profileHours: TemplateHoursWindow[] | null;
  /** Template defaults; no longer edited in onboarding. */
  hours: DayHours[];
  services: ServiceRow[];
  publishWebsite: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const toTime = (minute: number) => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
export const toMinute = (time: string) => {
  const [h, m] = time.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

let seq = 0;
export const newServiceKey = () => `svc-${++seq}`;

export function hoursFromTemplate(template: IndustryTemplate): DayHours[] {
  return DAY_NAMES.map((_, i) => {
    const window = template.hours.find((h) => h.isoWeekday === i + 1);
    return {
      isoWeekday: i + 1,
      open: !!window,
      start: toTime(window?.startMinute ?? 600),
      end: toTime(window?.endMinute ?? 1140),
    };
  });
}

export function servicesFromTemplate(template: IndustryTemplate): ServiceRow[] {
  return template.services.map((s) => ({
    key: newServiceKey(),
    name: s.name,
    durationMinutes: String(s.durationMinutes),
    price: s.priceAmount === undefined ? '' : String(s.priceAmount / 100),
  }));
}

export function toHoursPayload(hours: DayHours[]): TemplateHoursWindow[] {
  return hours
    .filter((d) => d.open && toMinute(d.end) > toMinute(d.start))
    .map((d) => ({ isoWeekday: d.isoWeekday, startMinute: toMinute(d.start), endMinute: toMinute(d.end) }));
}

export function toServicesPayload(services: ServiceRow[]): TemplateService[] {
  return services
    .filter((s) => s.name.trim())
    .map((s) => {
      const price = s.price.trim() === '' ? undefined : Number(s.price);
      return {
        name: s.name.trim(),
        durationMinutes: Math.max(5, Math.round(Number(s.durationMinutes) || 30)),
        ...(price === undefined || Number.isNaN(price) ? {} : { priceAmount: Math.round(price * 100) }),
      };
    });
}

/** Step 1 is done: a place was picked (or the name was entered by hand) and the name is usable. */
export const basicsComplete = (form: OnboardingForm) =>
  (!!form.place || form.manual) && form.name.trim().length >= 2;

/** Rough preview of the auto slug (the backend picks the real one: 3–16 chars, unique). */
export function previewSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16)
    .replace(/-+$/g, '');
  return slug.length >= 3 ? slug : 'your-business';
}

interface PlacesPoint {
  day?: number;
  hour?: number;
  minute?: number;
}

/**
 * Google Places `regularOpeningHours.periods` → weekly windows. Places days are 0 = Sunday … 6 = Saturday.
 * A period without `close` is open 24 hours; one that closes on a later day is cut at midnight.
 */
export function hoursFromPlaces(periods: unknown[] | undefined | null): TemplateHoursWindow[] | null {
  if (!Array.isArray(periods) || !periods.length) return null;
  const windows: TemplateHoursWindow[] = [];
  for (const raw of periods) {
    const period = raw as { open?: PlacesPoint; close?: PlacesPoint };
    const open = period.open;
    if (!open || typeof open.day !== 'number') continue;
    const isoWeekday = open.day === 0 ? 7 : open.day;
    const startMinute = (open.hour ?? 0) * 60 + (open.minute ?? 0);
    const close = period.close;
    const endMinute = !close || close.day !== open.day ? 1440 : (close.hour ?? 0) * 60 + (close.minute ?? 0);
    if (isoWeekday >= 1 && isoWeekday <= 7 && endMinute > startMinute && windows.length < 28)
      windows.push({ isoWeekday, startMinute, endMinute: Math.min(endMinute, 1440) });
  }
  return windows.length ? windows : null;
}
