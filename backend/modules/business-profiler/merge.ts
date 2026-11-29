/**
 * Merge gathered evidence into one profile.
 * 1. Deterministic baseline: Google Places owns name, address, geo, phone, hours, rating, status, maps URL;
 *    the website supplies emails, extra phones, socials, established year and the meta description.
 * 2. Optional LLM pass (DeepSeek v4.1 Flash via OpenRouter through modules/ai on Google ADK, when OPENROUTER_API_KEY is set): writes the description and extracts
 *    services and people from the fetched page text only. Every item must cite one of the fetched URLs or it is
 *    dropped, and the LLM can never override the Places-owned fields. Missing stays null.
 */
import { z } from 'zod';
import { createModelFromEnv, generateText } from '../ai';
import type { PlaceDetails } from './sources/google-places';
import type { ListingEvidence } from './sources/directories';
import type { WebsiteEvidence } from './sources/website';
import type { WebSearchResult } from './sources/web-search';
import { industryFromTypes } from './industry';
import type { Confidence, FieldProvenance, Listing, MergedProfile } from './types';

export interface Evidence {
  place: PlaceDetails;
  website: WebsiteEvidence | null;
  listings: ListingEvidence[];
  webSearch: WebSearchResult | null;
  listingIndex: Listing[];
}

const prov = (sourceUrl: string | null, confidence: Confidence): FieldProvenance => ({
  sourceUrl,
  confidence,
});

function digits(phone: string) {
  const d = phone.replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

export function baselineProfile(e: Evidence): MergedProfile {
  const { place, website } = e;
  const fields: Record<string, FieldProvenance> = {};
  const placeUrl = place.sourceUrl;

  const phones: string[] = [];
  const seen = new Set<string>();
  // Per-item provenance lives under "phones.<i>" / "emails.<i>"; "phones" / "emails" is the primary one.
  const addPhone = (value: string | null, sourceUrl: string, confidence: Confidence) => {
    if (!value) return;
    const key = digits(value);
    if (key.length < 8 || seen.has(key)) return;
    seen.add(key);
    fields[`phones.${phones.length}`] = prov(sourceUrl, confidence);
    fields.phones ??= prov(sourceUrl, confidence);
    phones.push(value);
  };
  addPhone(place.internationalPhone ?? place.nationalPhone, placeUrl, 'high');
  for (const p of website?.phones ?? []) addPhone(p.value, p.sourceUrl, 'medium');
  (website?.emails ?? []).forEach((m, i) => (fields[`emails.${i}`] = prov(m.sourceUrl, 'medium')));

  const socials: Record<string, string> = {};
  for (const l of e.listingIndex) if (isSocial(l.source) && !socials[l.source]) socials[l.source] = l.url;

  const homepage = website?.pages.find((p) => p.ok);
  const description = place.editorialSummary ?? homepage?.description ?? null;
  if (place.editorialSummary) fields.description = prov(placeUrl, 'high');
  else if (homepage?.description) fields.description = prov(homepage.url, 'medium');

  const industry = industryFromTypes(place.primaryType, place.types);
  for (const key of [
    'name',
    'address',
    'geo',
    'hours',
    'rating',
    'reviewCount',
    'businessStatus',
    'category',
  ])
    fields[key] = prov(placeUrl, 'high');
  fields.industry = prov(placeUrl, industry === 'general' ? 'low' : 'medium');
  if (place.website) fields.website = prov(placeUrl, 'high');
  if (website?.emails.length) fields.emails = prov(website.emails[0]!.sourceUrl, 'medium');
  if (website?.establishedYear) fields.establishedYear = prov(website.establishedYear.sourceUrl, 'medium');

  return {
    name: place.name,
    industry,
    category: place.primaryTypeDisplayName ?? place.primaryType,
    description,
    address: place.address,
    geo: place.lat !== null && place.lng !== null ? { lat: place.lat, lng: place.lng } : null,
    phones,
    emails: (website?.emails ?? []).map((m) => m.value),
    website: place.website,
    socials,
    hours: place.hours,
    services: [],
    people: [],
    rating: place.rating,
    reviewCount: place.reviewCount,
    establishedYear: website?.establishedYear?.value ?? null,
    businessStatus: place.businessStatus,
    googleMapsUrl: place.googleMapsUri,
    listings: e.listingIndex,
    photos: place.photos,
    fields,
  };
}

const SOCIAL = new Set(['facebook', 'instagram', 'linkedin', 'twitter', 'youtube', 'whatsapp', 'pinterest']);
const isSocial = (source: string) => SOCIAL.has(source);

const cited = z.object({ value: z.string().min(1).max(300), sourceUrl: z.string().min(1) });
const llmOutput = z.object({
  description: z
    .object({ value: z.string().min(1).max(1_200), sourceUrl: z.string().min(1) })
    .nullable()
    .optional(),
  services: z.array(cited).max(40).optional(),
  people: z
    .array(
      z.object({
        name: z.string().min(2).max(120),
        role: z.string().max(120).nullable().optional(),
        sourceUrl: z.string(),
      }),
    )
    .max(30)
    .optional(),
  establishedYear: z.object({ value: z.number().int(), sourceUrl: z.string() }).nullable().optional(),
  emails: z.array(cited).max(10).optional(),
});

function evidenceDocuments(e: Evidence): Array<{ url: string; kind: string; text: string }> {
  const docs: Array<{ url: string; kind: string; text: string }> = [];
  const p = e.place;
  docs.push({
    url: p.sourceUrl,
    kind: 'google_places',
    text: JSON.stringify({
      name: p.name,
      category: p.primaryTypeDisplayName,
      types: p.types,
      address: p.address.formatted,
      editorialSummary: p.editorialSummary,
    }),
  });
  for (const page of e.website?.pages ?? [])
    if (page.ok && page.text)
      docs.push({
        url: page.url,
        kind: 'website',
        text: [page.title, page.description, page.text].filter(Boolean).join('\n').slice(0, 5_000),
      });
  for (const l of e.listings)
    if (l.ok)
      docs.push({
        url: l.url,
        kind: `listing:${l.source}`,
        text: [l.title, l.description, JSON.stringify(l.structured ?? []), l.text]
          .filter(Boolean)
          .join('\n')
          .slice(0, 3_000),
      });
  for (const c of e.webSearch?.citations ?? [])
    if (c.snippet)
      docs.push({ url: c.url, kind: 'web_search_snippet', text: `${c.title ?? ''}\n${c.snippet}` });
  return docs;
}

function parseJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** System prompt for the profile-merge LLM pass (also shown on the dev /agents page). */
export const PROFILER_SYSTEM_PROMPT = [
  'You extract a business profile from the provided documents ONLY.',
  'Never use outside knowledge, never guess. If a fact is not stated in a document, omit it.',
  'Every value must carry the sourceUrl of the document that states it, copied exactly.',
  'web_search_snippet documents are weaker evidence: use them only when no website/listing states the fact.',
  'Reply with one JSON object and nothing else:',
  '{"description":{"value":"2-3 neutral sentences about what the business does","sourceUrl":"..."}|null,',
  '"services":[{"value":"service or speciality name","sourceUrl":"..."}],',
  '"people":[{"name":"person name","role":"e.g. Dentist, Founder or null","sourceUrl":"..."}],',
  '"establishedYear":{"value":2012,"sourceUrl":"..."}|null,',
  '"emails":[{"value":"name@domain","sourceUrl":"..."}]}',
  'Only people who work at THIS business (this branch if stated). Services: short names, no prices, max 25.',
].join('\n');

export interface LlmMergeResult {
  used: boolean;
  model?: string;
  costUsd?: number;
  note?: string;
}

/** Applies the LLM pass to `profile` in place. Never throws: on failure the baseline stands. */
export async function llmEnrich(profile: MergedProfile, e: Evidence): Promise<LlmMergeResult> {
  const model = createModelFromEnv();
  if (model.name === 'mock') return { used: false, note: 'OPENROUTER_API_KEY not set; deterministic merge only' };
  const docs = evidenceDocuments(e);
  if (docs.length < 2) return { used: false, note: 'No page text beyond Google Places' };
  const urls = new Set(docs.map((d) => d.url));
  const system = PROFILER_SYSTEM_PROMPT;
  const user = docs
    .map((d, i) => `### Document ${i + 1} (${d.kind}) sourceUrl=${d.url}\n${d.text}`)
    .join('\n\n');
  let result;
  try {
    result = await generateText({
      model,
      system,
      prompt: `Business: ${profile.name ?? 'unknown'}\n\n${user}`,
      maxTokens: 2_000,
      signal: AbortSignal.timeout(90_000),
    });
  } catch {
    return { used: false, note: 'Model request failed; deterministic merge only' };
  }
  const parsed = llmOutput.safeParse(parseJsonObject(result.text));
  if (!parsed.success)
    return { used: false, model: result.model, costUsd: result.costUsd, note: 'Model output invalid' };
  const out = parsed.data;
  const known = (url: string) => urls.has(url);
  const confidenceFor = (url: string): Confidence =>
    docs.find((d) => d.url === url)?.kind === 'web_search_snippet' ? 'low' : 'medium';

  if (
    out.description &&
    known(out.description.sourceUrl) &&
    profile.fields.description?.confidence !== 'high'
  ) {
    profile.description = out.description.value;
    profile.fields.description = {
      sourceUrl: out.description.sourceUrl,
      confidence: confidenceFor(out.description.sourceUrl),
    };
  }
  const services = (out.services ?? []).filter((s) => known(s.sourceUrl));
  if (services.length) {
    const seen = new Set<string>();
    profile.services = services
      .filter((s) => !seen.has(s.value.toLowerCase()) && seen.add(s.value.toLowerCase()))
      .map((s) => ({ name: s.value, sourceUrl: s.sourceUrl }));
    profile.fields.services = {
      sourceUrl: services[0]!.sourceUrl,
      confidence: confidenceFor(services[0]!.sourceUrl),
    };
  }
  const people = (out.people ?? []).filter((p) => known(p.sourceUrl));
  if (people.length) {
    profile.people = people.map((p) => ({ name: p.name, role: p.role ?? null, sourceUrl: p.sourceUrl }));
    profile.fields.people = {
      sourceUrl: people[0]!.sourceUrl,
      confidence: confidenceFor(people[0]!.sourceUrl),
    };
  }
  const year = out.establishedYear;
  if (
    !profile.establishedYear &&
    year &&
    known(year.sourceUrl) &&
    year.value >= 1850 &&
    year.value <= new Date().getFullYear()
  ) {
    profile.establishedYear = year.value;
    profile.fields.establishedYear = { sourceUrl: year.sourceUrl, confidence: confidenceFor(year.sourceUrl) };
  }
  for (const email of out.emails ?? []) {
    const value = email.value.toLowerCase();
    if (
      known(email.sourceUrl) &&
      /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(value) &&
      !profile.emails.includes(value)
    ) {
      profile.fields[`emails.${profile.emails.length}`] = {
        sourceUrl: email.sourceUrl,
        confidence: confidenceFor(email.sourceUrl),
      };
      profile.emails.push(value);
      profile.fields.emails ??= { sourceUrl: email.sourceUrl, confidence: confidenceFor(email.sourceUrl) };
    }
  }
  return { used: true, model: result.model, costUsd: result.costUsd };
}
