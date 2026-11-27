/**
 * Note templates. One per note type, each with a fixed folder and a strict, snake_case frontmatter schema so the
 * vault can be queried with Obsidian Bases (see bases.ts). Only `business-profile` is generated today; the others
 * are scaffolded as Obsidian template files (core Templates plugin, `{{title}}` / `{{date}}`) under `Templates/`
 * so people and future generators write notes with the same properties.
 */
import type {
  BusinessProfileView,
  FieldProvenance,
  Listing,
  Person,
  SourceRecord,
  StructuredAddress,
} from '../business-profiler';
import { DateValue, emitFrontmatter, toDate, type Properties } from './frontmatter';

export const TEMPLATE_VERSION = 1;
export const TEMPLATES_FOLDER = 'Templates';
export const BUSINESS_PROFILE_PATH = 'Business Profile.md';
/** Everything below this line in a generated note belongs to the user and survives regeneration. */
export const GENERATED_END = '<!-- d10:generated:end -->';

export interface NoteType {
  type: string;
  /** Folder new notes of this type go in ('' = vault root). */
  folder: string;
  /** Property names, in order. Every note of the type carries all of them (blank when unknown). */
  properties: string[];
}

const COMMON = ['type', 'template_version', 'business_id', 'tags', 'created', 'updated'];

export const NOTE_TYPES: NoteType[] = [
  {
    type: 'business-profile',
    folder: '',
    properties: [
      'type',
      'template_version',
      'business_id',
      'place_id',
      'name',
      'industry',
      'category',
      'city',
      'state',
      'country',
      'phone',
      'email',
      'website',
      'rating',
      'review_count',
      'established_year',
      'socials',
      'tags',
      'sources',
      'created',
      'updated',
      'profile_status',
    ],
  },
  { type: 'person', folder: 'people', properties: [...COMMON, 'name', 'role', 'source'] },
  {
    type: 'service',
    folder: 'services',
    properties: [...COMMON, 'name', 'price', 'duration_minutes', 'source'],
  },
  { type: 'listing', folder: 'listings', properties: [...COMMON, 'platform', 'url', 'found_via', 'source'] },
  { type: 'source', folder: 'sources', properties: [...COMMON, 'url', 'kind', 'fetched', 'ok'] },
];

/** Obsidian template file for a type: blank properties, `{{title}}` heading, `{{date}}` stamps. */
export function templateFile(noteType: NoteType): string {
  const lines = ['---'];
  for (const key of noteType.properties) {
    if (key === 'type') lines.push(`type: ${JSON.stringify(noteType.type)}`);
    else if (key === 'template_version') lines.push(`template_version: ${TEMPLATE_VERSION}`);
    else if (key === 'tags') lines.push('tags:', `  - ${JSON.stringify(noteType.type)}`);
    else if (key === 'created' || key === 'updated') lines.push(`${key}: "{{date:YYYY-MM-DD}}"`);
    else if (key === 'socials' || key === 'sources') lines.push(`${key}: []`);
    else lines.push(`${key}:`);
  }
  lines.push('---', '', '# {{title}}', '');
  return lines.join('\n');
}

export const templatePath = (noteType: NoteType) => `${TEMPLATES_FOLDER}/${noteType.type}.md`;

// ---- business profile ----------------------------------------------------------------------------------

/** Escape text so it renders literally in Markdown (names can contain *, _, [ ], # …). */
export function mdText(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\`*_[\]<>#|~])/g, '\\$1')
    .trim();
}

const httpUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
};

const hostLabel = (url: string) => {
  const host = new URL(url).hostname.replace(/^www\./, '');
  return /(^|\.)google\.[a-z.]+$/.test(host) || host === 'maps.app.goo.gl' ? 'Google Maps' : host;
};

/** Short display text for a URL: host + path, no scheme, query, hash or trailing slash. */
const urlLabel = (url: string) => {
  const u = new URL(url);
  const label = `${u.hostname}${u.pathname}`.replace(/\/$/, '');
  return label.length > 80 ? `${label.slice(0, 77)}…` : label;
};

/** `[label](<url>)`; angle brackets keep URLs with spaces or parentheses intact. */
const link = (label: string, url: string) => `[${mdText(label)}](<${url}>)`;
const cite = (url: string | null | undefined) => {
  const href = httpUrl(url);
  return href ? ` · ${link(hostLabel(href), href)}` : '';
};

const SOURCE_KIND_LABELS: Record<string, string> = {
  google_places: 'Google Places',
  website: 'Website',
  listing: 'Listing',
  web_search: 'Web search',
};

const LISTING_LABELS: Record<string, string> = {
  google_maps: 'Google Maps',
  justdial: 'Justdial',
  practo: 'Practo',
  indiamart: 'IndiaMART',
  facebook: 'Facebook',
  instagram: 'Instagram',
  linkedin: 'LinkedIn',
  twitter: 'X (Twitter)',
  youtube: 'YouTube',
  whatsapp: 'WhatsApp',
  pinterest: 'Pinterest',
  website: 'Website',
};
const titleCase = (s: string) => s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const listingLabel = (source: string) => LISTING_LABELS[source] ?? titleCase(source);

const tagPart = (value: string | null) =>
  value
    ? value
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
    : '';

/** The profiler view with its JSON columns typed (shapes per business-profiler/types.ts). */
type ProfileData = Omit<
  BusinessProfileView,
  'address' | 'phones' | 'emails' | 'socials' | 'people' | 'listings' | 'sources' | 'fieldSources'
> & {
  address: StructuredAddress | null;
  phones: string[];
  emails: string[];
  socials: Record<string, string> | null;
  people: Person[];
  listings: Listing[];
  sources: SourceRecord[];
  fieldSources: Record<string, FieldProvenance> | null;
};

const asList = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

export interface RenderInput {
  profile: BusinessProfileView;
  /** null for an unsaved preview (no business yet). */
  businessId: string | null;
  /** `created` of the existing note, kept across regenerations. */
  created: DateValue | null;
  /** User-owned text after GENERATED_END in the existing note. */
  userSection: string | null;
}

/** Render `Business Profile.md` from a profiler result. Never adds facts the profile does not hold. */
export function renderBusinessProfile({ profile, businessId, created, userSection }: RenderInput): string {
  const raw = profile as unknown as ProfileData;
  const p: ProfileData = {
    ...raw,
    address: raw.address && typeof raw.address === 'object' ? raw.address : null,
    phones: asList<string>(raw.phones),
    emails: asList<string>(raw.emails),
    people: asList<Person>(raw.people),
    listings: asList<Listing>(raw.listings),
    sources: asList<SourceRecord>(raw.sources),
  };
  const fields = p.fieldSources ?? {};
  const src = (key: string) => fields[key]?.sourceUrl ?? null;
  const address = p.address;
  const okSources = p.sources
    .filter((s) => s.ok)
    .map((s) => httpUrl(s.url))
    .filter((u): u is string => !!u);
  const socials = Object.values(p.socials ?? {})
    .map(httpUrl)
    .filter((u): u is string => !!u);
  const updated = toDate(p.completedAt ?? p.updatedAt);
  const industryTag = tagPart(p.industry);

  const properties: Properties = [
    ['type', 'business-profile'],
    ['template_version', TEMPLATE_VERSION],
    ['business_id', businessId],
    ['place_id', p.placeId],
    ['name', p.name],
    ['industry', p.industry],
    ['category', p.category],
    ['city', address?.city ?? address?.locality ?? null],
    ['state', address?.state ?? null],
    ['country', address?.country ?? null],
    ['phone', p.phones[0] ?? null],
    ['email', p.emails[0] ?? null],
    ['website', httpUrl(p.website)],
    ['rating', p.rating],
    ['review_count', p.reviewCount],
    ['established_year', p.establishedYear],
    ['socials', socials],
    ['tags', ['business-profile', ...(industryTag ? [`industry/${industryTag}`] : [])]],
    ['sources', [...new Set(okSources)]],
    ['created', created ?? updated],
    ['updated', updated],
    ['profile_status', p.status],
  ];

  const sections: string[] = [`# ${mdText(p.name ?? 'Business profile')}`];
  const section = (title: string, lines: string[]) => {
    const body = lines.filter(Boolean);
    if (body.length) sections.push(`## ${title}\n\n${body.join('\n')}`);
  };

  // About
  const about: string[] = [];
  if (p.description) about.push(`${mdText(p.description)}${cite(src('description'))}\n`);
  if (p.category) about.push(`- Category: ${mdText(p.category)}${cite(src('category'))}`);
  if (p.establishedYear) about.push(`- Established: ${p.establishedYear}${cite(src('establishedYear'))}`);
  if (p.businessStatus && p.businessStatus !== 'OPERATIONAL')
    about.push(
      `- Status: ${mdText(titleCase(p.businessStatus.toLowerCase()))}${cite(src('businessStatus'))}`,
    );
  if (about.length) about[about.length - 1] = about[about.length - 1]!.trimEnd();
  section('About', about);

  // Contact
  const contact: string[] = [];
  p.phones.forEach((phone, i) =>
    contact.push(`- Phone: ${mdText(phone)}${cite(src(`phones.${i}`) ?? src('phones'))}`),
  );
  p.emails.forEach((email, i) =>
    contact.push(`- Email: ${mdText(email)}${cite(src(`emails.${i}`) ?? src('emails'))}`),
  );
  const website = httpUrl(p.website);
  if (website) contact.push(`- Website: ${link(urlLabel(website), website)}${cite(src('website'))}`);
  section('Contact', contact);

  // Location
  const location: string[] = [];
  if (address?.formatted) location.push(`- Address: ${mdText(address.formatted)}${cite(src('address'))}`);
  const place = [address?.locality, address?.city, address?.state, address?.postalCode, address?.country]
    .filter((v, i, all): v is string => !!v && all.indexOf(v) === i)
    .join(', ');
  if (place && place !== address?.formatted) location.push(`- Area: ${mdText(place)}`);
  if (p.geo)
    location.push(`- Coordinates: ${p.geo.lat.toFixed(6)}, ${p.geo.lng.toFixed(6)}${cite(src('geo'))}`);
  const maps = httpUrl(p.googleMapsUrl);
  if (maps) location.push(`- ${link('Open in Google Maps', maps)}`);
  section('Location', location);

  // Online presence
  const online: string[] = [];
  if (p.rating !== null)
    online.push(
      `- Google rating: ${p.rating}${p.reviewCount !== null ? ` (${p.reviewCount} reviews)` : ''}${cite(src('rating'))}`,
    );
  for (const [network, url] of Object.entries(p.socials ?? {})) {
    const href = httpUrl(url);
    if (href) online.push(`- ${listingLabel(network)}: ${link(urlLabel(href), href)}`);
  }
  section('Online presence', online);

  // People
  section(
    'People',
    p.people.map(
      (person) =>
        `- ${mdText(person.name)}${person.role ? ` — ${mdText(person.role)}` : ''}${cite(person.sourceUrl)}`,
    ),
  );

  // Listings (social profiles are already under Online presence)
  const socialUrls = new Set(socials);
  section(
    'Listings',
    p.listings
      .filter((l) => !socialUrls.has(httpUrl(l.url) ?? ''))
      .map((l) => {
        const href = httpUrl(l.url);
        return href ? `- ${link(listingLabel(l.source), href)}` : '';
      }),
  );

  // Sources
  section(
    'Sources',
    p.sources.map((s) => {
      const href = httpUrl(s.url);
      const kind = SOURCE_KIND_LABELS[s.kind] ?? titleCase(s.kind);
      const when = s.fetchedAt ? ` · ${s.fetchedAt.slice(0, 10)}` : '';
      if (!href) return s.ok ? `- ${kind}${when}` : '';
      return `- ${link(urlLabel(href), href)} — ${kind}${when}${s.ok ? '' : ' (unreachable)'}`;
    }),
  );

  const user = userSection?.trim() ? userSection.replace(/^\n+/, '') : '## Notes\n';
  return `${emitFrontmatter(properties)}\n\n${sections.join('\n\n')}\n\n${GENERATED_END}\n\n${user.trimEnd()}\n`;
}
