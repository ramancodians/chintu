/**
 * Business profiler: Google place id → public business profile (BusinessProfile row).
 * Jobs run in-process and asynchronously; `start` returns immediately with the row's current status.
 * Idempotent per placeId: an existing profile is returned as is unless `refresh` is set. A row left
 * PENDING/RUNNING by a restarted process is treated as stale after STALE_MS and restarted.
 */
import type { Prisma } from '../../generated/prisma/client';
import type { PrismaClient } from '../../lib/prisma';
import { runAccountedAi } from '../ai-credits/integration';
import { recordAiSupplierCost } from '../ai-credits/metering';
import { AI_CREDIT_FEATURES } from '../ai-credits/pricing';
import { baselineProfile, llmEnrich, type Evidence } from './merge';
import { fetchListing, type ListingEvidence } from './sources/directories';
import { fetchPlaceDetails, PlacesError, placesApiKey } from './sources/google-places';
import { gatherWebsite, type WebsiteEvidence } from './sources/website';
import { searchListings, type WebSearchResult } from './sources/web-search';
import { PLACE_ID_PATTERN, type Listing, type ProfileStatus, type SourceRecord } from './types';

const STALE_MS = 10 * 60_000;
const MAX_LISTING_FETCHES = 5;
const MAX_CONCURRENT_JOBS = 3;

export class BusinessProfilerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function assertPlaceId(value: unknown): string {
  if (typeof value !== 'string' || !PLACE_ID_PATTERN.test(value.trim()))
    throw new BusinessProfilerError(400, 'A Google Place ID (placeId) is required.');
  return value.trim();
}

type ProfileRow = Prisma.BusinessProfileGetPayload<object>;

function publicProfileMeta(value: Prisma.JsonValue) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { llm, webSearch, ...meta } = value;
  const publicComponent = (part: Prisma.JsonValue) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return null;
    const result = { ...part };
    delete result.costUsd;
    return result;
  };
  return {
    ...meta,
    ...(llm !== undefined ? { llm: publicComponent(llm) } : {}),
    ...(webSearch !== undefined ? { webSearch: publicComponent(webSearch) } : {}),
  };
}

export function serializeProfile(row: ProfileRow) {
  return {
    placeId: row.placeId,
    businessId: row.businessId,
    status: row.status as ProfileStatus,
    error: row.error,
    name: row.name,
    industry: row.industry,
    category: row.category,
    description: row.description,
    address: row.address,
    geo: row.lat !== null && row.lng !== null ? { lat: row.lat, lng: row.lng } : null,
    phones: row.phones,
    emails: row.emails,
    website: row.website,
    socials: row.socials ?? {},
    hours: row.hours,
    services: row.services,
    people: row.people,
    rating: row.rating,
    reviewCount: row.reviewCount,
    establishedYear: row.establishedYear,
    businessStatus: row.businessStatus,
    googleMapsUrl: row.googleMapsUrl,
    listings: row.listings,
    photos: row.photos,
    sources: row.sources,
    fieldSources: row.fieldSources ?? {},
    meta: publicProfileMeta(row.meta),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
export type BusinessProfileView = ReturnType<typeof serializeProfile>;

const json = (value: unknown) => value as Prisma.InputJsonValue;

/** Called after a profile reaches DONE. Errors are logged, never fail the job. */
export type ProfileDoneListener = (event: {
  placeId: string;
  businessId: string | null;
}) => Promise<void> | void;

/** Gathering stage shown while RUNNING (`meta.stage`). */
export type ProfileStage = 'google' | 'website' | 'listings' | 'merge';

interface StartProfileInput {
  placeId: unknown;
  refresh?: boolean;
  userId?: string | null;
  businessId?: string | null;
  creditBusinessId?: string | null;
  channel?: 'web' | 'mcp' | 'onboarding';
}

export class BusinessProfilerService {
  private starting = new Map<string, Promise<{ profile: BusinessProfileView; started: boolean }>>();
  private running = new Map<string, Promise<void>>();
  private queue: Array<() => void> = [];
  private active = 0;
  private doneListeners: ProfileDoneListener[] = [];

  constructor(private prisma: PrismaClient) {}

  /** Subscribe to finished profiles (e.g. the knowledge base writes its profile note). */
  onDone(listener: ProfileDoneListener): void {
    this.doneListeners.push(listener);
  }

  private setStage(placeId: string, stage: ProfileStage) {
    return this.prisma.businessProfile
      .update({ where: { placeId }, data: { meta: json({ stage }) } })
      .catch(() => undefined);
  }

  async get(placeIdInput: unknown): Promise<BusinessProfileView | null> {
    const placeId = assertPlaceId(placeIdInput);
    const row = await this.prisma.businessProfile.findUnique({ where: { placeId } });
    return row ? serializeProfile(row) : null;
  }

  /** Start (or return) the profile job for a place. Never waits for the gathering. */
  async start(input: StartProfileInput): Promise<{ profile: BusinessProfileView; started: boolean }> {
    const placeId = assertPlaceId(input.placeId);
    if (!placesApiKey()) throw new BusinessProfilerError(503, 'Business profiling is not configured.');
    const start = (this.starting.get(placeId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.startProfile(placeId, input));
    this.starting.set(placeId, start);
    try {
      return await start;
    } finally {
      if (this.starting.get(placeId) === start) this.starting.delete(placeId);
    }
  }

  private async startProfile(placeId: string, input: StartProfileInput) {
    const existing = await this.prisma.businessProfile.findUnique({ where: { placeId } });
    const inFlight = this.running.has(placeId);
    const stale =
      existing &&
      (existing.status === 'PENDING' || existing.status === 'RUNNING') &&
      !inFlight &&
      Date.now() - existing.updatedAt.getTime() > STALE_MS;
    if (existing && (inFlight || (!input.refresh && !stale))) {
      const linked =
        input.businessId && !existing.businessId
          ? await this.prisma.businessProfile.update({
              where: { placeId },
              data: { businessId: input.businessId },
            })
          : existing;
      return { profile: serializeProfile(linked), started: false };
    }

    const row = await this.prisma.businessProfile.upsert({
      where: { placeId },
      create: {
        placeId,
        businessId: input.businessId ?? null,
        requestedByUserId: input.userId ?? null,
        status: 'PENDING',
      },
      update: {
        status: 'PENDING',
        error: null,
        ...(input.businessId ? { businessId: input.businessId } : {}),
        ...(input.userId ? { requestedByUserId: input.userId } : {}),
      },
    });
    const businessId = input.creditBusinessId ?? input.businessId;
    const actorId = input.userId;
    const job = (
      businessId && actorId
        ? runAccountedAi(this.prisma, {
            businessId,
            actorId,
            channel: input.channel ?? 'onboarding',
            feature: AI_CREDIT_FEATURES.PROFILE_REFRESH,
            request: { profileId: row.id },
            execute: async () => {
              const done = await this.schedule(placeId);
              return {
                value: {},
                deliveredUnits: done ? 1 : 0,
                ...(done ? { resultRef: { kind: 'business_profile' as const, ids: [row.id] } } : {}),
              };
            },
          })
            .then(() => undefined)
            .catch(async () => {
              // A failed reservation can leave a profile queued. A completed profile remains available if settlement needs review.
              console.warn('[business-profiler] profile credit record requires reconciliation', {
                profileId: row.id,
              });
              await this.prisma.businessProfile
                .updateMany({
                  where: { id: row.id, status: 'PENDING' },
                  data: { status: 'FAILED', error: 'Could not start the profile. Try again.' },
                })
                .catch(() => undefined);
            })
        : this.schedule(placeId).then(() => undefined)
    ).finally(() => this.running.delete(placeId));
    this.running.set(placeId, job);
    return { profile: serializeProfile(row), started: true };
  }

  /** Await an in-flight job (used by MCP `run` with wait, and by scripts). */
  async waitFor(placeId: string, timeoutMs = 120_000): Promise<void> {
    const job = this.running.get(placeId);
    if (!job) return;
    await Promise.race([job, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  }

  private async schedule(placeId: string): Promise<boolean> {
    if (this.active >= MAX_CONCURRENT_JOBS) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    try {
      return await this.run(placeId);
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }

  private async run(placeId: string): Promise<boolean> {
    const sources: SourceRecord[] = [];
    try {
      await this.prisma.businessProfile.update({
        where: { placeId },
        data: {
          status: 'RUNNING',
          startedAt: new Date(),
          completedAt: null,
          meta: json({ stage: 'google' }),
        },
      });

      // 1. Google Places (required)
      const place = await fetchPlaceDetails(placeId).finally(() =>
        recordAiSupplierCost({
          attemptKey: 'google-place-details',
          provider: 'google-places',
          payer: 'd10',
          source: 'place-details-attempt',
          status: 'unknown',
          units: 1,
        }),
      );
      sources.push({ url: place.sourceUrl, kind: 'google_places', fetchedAt: place.fetchedAt, ok: true });

      // 2. Website and 3a. web search run in parallel
      await this.setStage(placeId, 'website');
      const [website, webSearch] = await Promise.all([
        place.website ? gatherWebsite(place.website) : Promise.resolve<WebsiteEvidence | null>(null),
        place.name
          ? searchListings(place.name, place.address.locality ?? place.address.city)
          : Promise.resolve<WebSearchResult | null>(null),
      ]);
      for (const page of website?.pages ?? [])
        sources.push({
          url: page.url,
          kind: 'website',
          fetchedAt: page.fetchedAt,
          ok: page.ok,
          note: page.note,
        });
      if (webSearch?.available)
        sources.push({
          url: `gemini:google-search?q=${encodeURIComponent(webSearch.query)}`,
          kind: 'web_search',
          fetchedAt: webSearch.fetchedAt,
          ok: !webSearch.note,
          note: webSearch.note ?? `${webSearch.citations.length} citations`,
        });

      await this.setStage(placeId, 'listings');
      // 3b. Listing index (dedup by URL), then fetch a few directory pages for evidence
      const listingIndex: Listing[] = [];
      const seen = new Set<string>();
      const addListing = (source: string, url: string, foundVia: string) => {
        const key = url.replace(/\/$/, '').toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        listingIndex.push({ source, url, foundVia, fetched: null });
      };
      if (place.googleMapsUri) addListing('google_maps', place.googleMapsUri, 'places');
      for (const l of website?.outboundListings ?? []) addListing(l.source, l.url, 'website_link');
      for (const l of webSearch?.listings ?? []) addListing(l.source, l.url, 'web_search');

      const toFetch = listingIndex
        .filter((l) => l.source !== 'google_maps' && !isSocialSource(l.source))
        .slice(0, MAX_LISTING_FETCHES);
      const listings: ListingEvidence[] = await Promise.all(
        toFetch.map((l) => fetchListing(l.source, l.url)),
      );
      listings.forEach((evidence, i) => {
        toFetch[i]!.fetched = evidence.ok;
        sources.push({
          url: evidence.url,
          kind: 'listing',
          fetchedAt: evidence.fetchedAt,
          ok: evidence.ok,
          note: evidence.note,
        });
      });

      // 4. Merge
      await this.setStage(placeId, 'merge');
      const evidence: Evidence = { place, website, listings, webSearch, listingIndex };
      const profile = baselineProfile(evidence);
      const llm = await llmEnrich(profile, evidence);

      const done = await this.prisma.businessProfile.update({
        where: { placeId },
        data: {
          status: 'DONE',
          error: null,
          name: profile.name,
          industry: profile.industry,
          category: profile.category,
          description: profile.description,
          address: json(profile.address),
          lat: profile.geo?.lat ?? null,
          lng: profile.geo?.lng ?? null,
          phones: json(profile.phones),
          emails: json(profile.emails),
          website: profile.website,
          socials: json(profile.socials),
          hours: profile.hours ? json(profile.hours) : undefined,
          services: json(profile.services),
          people: json(profile.people),
          rating: profile.rating,
          reviewCount: profile.reviewCount,
          establishedYear: profile.establishedYear,
          businessStatus: profile.businessStatus,
          googleMapsUrl: profile.googleMapsUrl,
          listings: json(profile.listings),
          photos: json(profile.photos),
          sources: json(sources),
          fieldSources: json(profile.fields),
          meta: json({
            llm,
            webSearch: webSearch
              ? {
                  available: webSearch.available,
                  note: webSearch.note ?? null,
                  costUsd: webSearch.costUsd ?? null,
                }
              : null,
          }),
          completedAt: new Date(),
        },
      });
      for (const listener of this.doneListeners)
        await Promise.resolve()
          .then(() => listener({ placeId, businessId: done.businessId }))
          .catch((error) => console.error('[business-profiler] done listener failed', placeId, error));
      return true;
    } catch (error) {
      const message =
        error instanceof PlacesError ? error.message : 'Profile gathering failed. Try again with refresh.';
      if (!(error instanceof PlacesError)) console.error('[business-profiler] job failed', placeId, error);
      await this.prisma.businessProfile
        .update({
          where: { placeId },
          data: { status: 'FAILED', error: message, sources: json(sources), completedAt: new Date() },
        })
        .catch((updateError) => console.error('[business-profiler] could not record failure', updateError));
      return false;
    }
  }
}

const SOCIAL_SOURCES = new Set([
  'facebook',
  'instagram',
  'linkedin',
  'twitter',
  'youtube',
  'whatsapp',
  'pinterest',
]);
function isSocialSource(source: string) {
  return SOCIAL_SOURCES.has(source);
}

const instances = new WeakMap<PrismaClient, BusinessProfilerService>();
/** One shared service per Prisma client, so REST and MCP see the same in-flight jobs. */
export function getBusinessProfiler(prisma: PrismaClient): BusinessProfilerService {
  let service = instances.get(prisma);
  if (!service) {
    service = new BusinessProfilerService(prisma);
    instances.set(prisma, service);
  }
  return service;
}

/** The caller's business id, but only when that business is this place (or has no place yet). */
export async function linkableBusinessId(
  prisma: PrismaClient,
  businessId: string | null | undefined,
  placeId: string,
): Promise<string | null> {
  if (!businessId) return null;
  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { placeId: true } });
  return business && (!business.placeId || business.placeId === placeId) ? businessId : null;
}
