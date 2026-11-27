/** Shapes shared by the business-profiler sources, merger and service. */

export const PROFILE_STATUSES = ['PENDING', 'RUNNING', 'DONE', 'FAILED'] as const;
export type ProfileStatus = (typeof PROFILE_STATUSES)[number];

/** Google place ids are URL-safe base64-ish tokens. Anything else is rejected before any network call. */
export const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{10,512}$/;

export type Confidence = 'high' | 'medium' | 'low';

export interface StructuredAddress {
  formatted: string | null;
  line1: string | null;
  locality: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string | null;
  countryCode: string | null;
}

export interface Geo {
  lat: number;
  lng: number;
}

export interface Person {
  name: string;
  role: string | null;
  sourceUrl: string;
}

export interface ServiceItem {
  name: string;
  sourceUrl: string;
}

export interface Listing {
  /** e.g. google_maps, practo, justdial, indiamart, facebook, instagram, linkedin, website */
  source: string;
  url: string;
  /** How the URL was found: places | website_link | web_search */
  foundVia: string;
  /** Did a direct fetch of the listing succeed (null = not attempted). */
  fetched: boolean | null;
}

export interface Photo {
  /** Places photo resource name (fetch via Places Photo media endpoint with a server key). */
  name: string;
  widthPx: number | null;
  heightPx: number | null;
  attribution: string | null;
}

export interface SourceRecord {
  url: string;
  kind: 'google_places' | 'website' | 'listing' | 'web_search';
  fetchedAt: string;
  ok: boolean;
  note?: string;
}

/** Per-field provenance: where the final value came from and how sure we are. */
export interface FieldProvenance {
  sourceUrl: string | null;
  confidence: Confidence;
}

export interface HoursInfo {
  /** Places weekdayDescriptions, e.g. "Monday: 10:00 AM – 8:00 PM". */
  weekdayText: string[];
  /** Places regularOpeningHours.periods (raw). */
  periods: unknown[];
}

/** The merged profile (persisted on BusinessProfile). */
export interface MergedProfile {
  name: string | null;
  industry: string | null;
  category: string | null;
  description: string | null;
  address: StructuredAddress | null;
  geo: Geo | null;
  phones: string[];
  emails: string[];
  website: string | null;
  socials: Record<string, string>;
  hours: HoursInfo | null;
  services: ServiceItem[];
  people: Person[];
  rating: number | null;
  reviewCount: number | null;
  establishedYear: number | null;
  businessStatus: string | null;
  googleMapsUrl: string | null;
  listings: Listing[];
  photos: Photo[];
  fields: Record<string, FieldProvenance>;
}
