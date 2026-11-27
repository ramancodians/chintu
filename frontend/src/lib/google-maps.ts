// Ported from ../d10/frontend/src/lib/google-maps.ts (Places only). Browser key: VITE_GOOGLE_MAPS_API_KEY.
import { importLibrary, setOptions } from '@googlemaps/js-api-loader';

const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
export const googleMapsConfigured = Boolean(apiKey);
let configured = false;
let placesPromise: Promise<void> | null = null;

function configureMaps() {
  if (!apiKey) throw new Error('Google Maps is unavailable in this environment.');
  if (configured) return;
  setOptions({ key: apiKey, v: 'weekly' });
  configured = true;
}

/** Loads the Places library (Places API (New): AutocompleteSuggestion / Place). */
export function loadGooglePlaces(): Promise<void> {
  configureMaps();
  placesPromise ??= importLibrary('places').then(() => undefined);
  return placesPromise;
}

export type LatLng = { lat: number; lng: number };
let locationPromise: Promise<LatLng | null> | null = null;
let resolvedLocation: LatLng | null | undefined;

/**
 * Approximate browser location for nearest-first suggestions, asked lazily and cached for the session.
 * Resolves null when denied, unavailable or slow; callers then search India-wide (Google IP-biases by default).
 */
export function requestApproxLocation(): Promise<LatLng | null> {
  locationPromise ??= new Promise<LatLng | null>((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({ lat: coords.latitude, lng: coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 30 * 60 * 1000 },
    );
  }).then((location) => {
    resolvedLocation = location;
    return location;
  });
  return locationPromise;
}

/** Location if already known; otherwise waits at most `waitMs` so a pending permission prompt never stalls search. */
export async function currentApproxLocation(waitMs: number): Promise<LatLng | null> {
  if (resolvedLocation !== undefined) return resolvedLocation;
  const pending = requestApproxLocation();
  return Promise.race([
    pending,
    new Promise<null>((resolve) => window.setTimeout(() => resolve(null), waitMs)),
  ]);
}

/** Square bounds of `radiusMeters` around a point (Places locationRestriction accepts rectangles only). */
export function boundsAround({ lat, lng }: LatLng, radiusMeters: number): google.maps.LatLngBoundsLiteral {
  const dLat = radiusMeters / 111_320;
  const dLng = radiusMeters / (111_320 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
  return {
    south: Math.max(lat - dLat, -90),
    north: Math.min(lat + dLat, 90),
    west: lng - dLng,
    east: lng + dLng,
  };
}
