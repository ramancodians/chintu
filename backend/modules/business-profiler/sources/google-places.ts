/**
 * Google Places API (New) — Place Details for one place id (field mask adapted from
 * ../d10/backend/services/google-places.service.ts). Server key: GOOGLE_PLACES_API_KEY.
 */
import type { HoursInfo, Photo, StructuredAddress } from '../types';

const FIELD_MASK = [
  'id',
  'displayName',
  'formattedAddress',
  'addressComponents',
  'location',
  'nationalPhoneNumber',
  'internationalPhoneNumber',
  'websiteUri',
  'regularOpeningHours',
  'primaryType',
  'primaryTypeDisplayName',
  'types',
  'rating',
  'userRatingCount',
  'photos',
  'businessStatus',
  'googleMapsUri',
  'editorialSummary',
].join(',');

export class PlacesError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface PlaceDetails {
  placeId: string;
  name: string | null;
  address: StructuredAddress;
  lat: number | null;
  lng: number | null;
  nationalPhone: string | null;
  internationalPhone: string | null;
  website: string | null;
  hours: HoursInfo | null;
  primaryType: string | null;
  primaryTypeDisplayName: string | null;
  types: string[];
  rating: number | null;
  reviewCount: number | null;
  photos: Photo[];
  businessStatus: string | null;
  googleMapsUri: string | null;
  editorialSummary: string | null;
  sourceUrl: string;
  fetchedAt: string;
}

export function placesApiKey(): string | null {
  return process.env.GOOGLE_PLACES_API_KEY || null;
}

interface AddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

function structuredAddress(formatted: string | null, components: AddressComponent[]): StructuredAddress {
  const pick = (type: string, short = false) => {
    const c = components.find((item) => item.types?.includes(type));
    return (short ? c?.shortText : c?.longText) ?? null;
  };
  const line1 = [pick('premise'), pick('street_number'), pick('route')].filter(Boolean).join(', ') || null;
  return {
    formatted,
    line1,
    locality: pick('sublocality_level_1') ?? pick('sublocality') ?? pick('neighborhood'),
    city: pick('locality') ?? pick('administrative_area_level_3') ?? pick('administrative_area_level_2'),
    state: pick('administrative_area_level_1'),
    postalCode: pick('postal_code'),
    country: pick('country'),
    countryCode: pick('country', true),
  };
}

export async function fetchPlaceDetails(placeId: string): Promise<PlaceDetails> {
  const key = placesApiKey();
  if (!key) throw new PlacesError(503, 'Google Places is not configured (GOOGLE_PLACES_API_KEY).');
  const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`;
  let response: Response;
  try {
    response = await fetch(`${url}?languageCode=en`, {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': FIELD_MASK },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new PlacesError(502, 'Google Places request failed.');
  }
  if (response.status === 400 || response.status === 404)
    throw new PlacesError(404, 'Google Places does not recognise that place id.');
  if (!response.ok) throw new PlacesError(502, `Google Places returned ${response.status}.`);
  const data = (await response.json()) as any;
  const formatted: string | null = data.formattedAddress ?? null;
  const hours = data.regularOpeningHours;
  return {
    placeId: data.id ?? placeId,
    name: data.displayName?.text ?? null,
    address: structuredAddress(
      formatted,
      Array.isArray(data.addressComponents) ? data.addressComponents : [],
    ),
    lat: typeof data.location?.latitude === 'number' ? data.location.latitude : null,
    lng: typeof data.location?.longitude === 'number' ? data.location.longitude : null,
    nationalPhone: data.nationalPhoneNumber ?? null,
    internationalPhone: data.internationalPhoneNumber ?? null,
    website: data.websiteUri ?? null,
    hours: hours
      ? {
          weekdayText: Array.isArray(hours.weekdayDescriptions) ? hours.weekdayDescriptions : [],
          periods: Array.isArray(hours.periods) ? hours.periods : [],
        }
      : null,
    primaryType: data.primaryType ?? null,
    primaryTypeDisplayName: data.primaryTypeDisplayName?.text ?? null,
    types: Array.isArray(data.types) ? data.types : [],
    rating: typeof data.rating === 'number' ? data.rating : null,
    reviewCount: typeof data.userRatingCount === 'number' ? data.userRatingCount : null,
    photos: (Array.isArray(data.photos) ? data.photos : []).slice(0, 10).map((photo: any): Photo => ({
      name: String(photo.name),
      widthPx: photo.widthPx ?? null,
      heightPx: photo.heightPx ?? null,
      attribution: photo.authorAttributions?.[0]?.displayName ?? null,
    })),
    businessStatus: data.businessStatus ?? null,
    googleMapsUri: data.googleMapsUri ?? null,
    editorialSummary: data.editorialSummary?.text ?? null,
    sourceUrl: data.googleMapsUri ?? `https://www.google.com/maps/place/?q=place_id:${placeId}`,
    fetchedAt: new Date().toISOString(),
  };
}
