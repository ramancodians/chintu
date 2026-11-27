// Adapted from ../d10/frontend/src/components/ClinicNameAutocomplete.tsx ("details" mode), without the
// dental-only type filter. Places API (New) via the Maps JS SDK: AutocompleteSuggestion → Place.fetchFields.
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Input } from '@/components/ui/input';
import { boundsAround, currentApproxLocation, requestApproxLocation } from '@/lib/google-maps';
import type { LatLng } from '@/lib/google-maps';
import { cn } from '@/lib/utils';

export const PLACE_DETAIL_FIELDS = [
  'displayName',
  'formattedAddress',
  'id',
  'internationalPhoneNumber',
  'nationalPhoneNumber',
  'primaryType',
];

// India only. Nearest first: city → region → wider region (rectangle restrictions), then India-wide biased to the user.
const REGION_CODES = ['in'];
const TIER_RADII_METERS = [25_000, 150_000, 500_000];
const LOCATION_WAIT_MS = 1500;

type AutocompleteRequest = google.maps.places.AutocompleteRequest;

function searchTiers(location: LatLng | null): Partial<AutocompleteRequest>[] {
  if (!location) return [{}];
  return [
    ...TIER_RADII_METERS.map((radius) => ({
      locationRestriction: boundsAround(location, radius),
      origin: location,
    })),
    { locationBias: { center: location, radius: 50_000 }, origin: location },
  ];
}

function byDistance(a: google.maps.places.PlacePrediction, b: google.maps.places.PlacePrediction) {
  return (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity);
}

function formatDistance(meters: number) {
  return meters < 1000
    ? `${Math.round(meters / 10) * 10} m`
    : `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`;
}

interface Props {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** Maps JS + Places library loaded. */
  enabled: boolean;
  autoFocus?: boolean;
  placeholder?: string;
  onSelect: (place: google.maps.places.Place, name: string) => void;
}

export default function PlaceAutocomplete({
  id,
  value,
  onChange,
  enabled,
  autoFocus = false,
  placeholder,
  onSelect,
}: Props) {
  const [predictions, setPredictions] = useState<google.maps.places.PlacePrediction[]>([]);
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const generation = useRef(0);
  const session = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const sessionStarted = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = `${id}-suggestions`;

  useEffect(() => {
    if (open && active >= 0) listRef.current?.children.item(active)?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  useEffect(() => {
    const requestId = ++generation.current;
    setPredictions([]);
    setOpen(false);
    setActive(-1);
    setLoading(false);
    setNotice('');
    if (!value.trim()) session.current = null;
    if (!enabled || !focused || value.trim().length < 2) return;

    const timer = window.setTimeout(async () => {
      setLoading(true);
      try {
        if (!session.current || Date.now() - sessionStarted.current > 3 * 60 * 1000) {
          session.current = new google.maps.places.AutocompleteSessionToken();
          sessionStarted.current = Date.now();
        }
        const location = await currentApproxLocation(LOCATION_WAIT_MS);
        if (generation.current !== requestId) return;
        let results: google.maps.places.PlacePrediction[] = [];
        // Stop at the first tier with results; all tiers share the session token.
        for (const tier of searchTiers(location)) {
          const response = await google.maps.places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
            input: value.trim(),
            sessionToken: session.current,
            includedRegionCodes: REGION_CODES,
            region: 'in',
            ...tier,
          });
          if (generation.current !== requestId) return;
          results = response.suggestions.flatMap((suggestion) =>
            suggestion.placePrediction ? [suggestion.placePrediction] : [],
          );
          if (results.length) break;
        }
        results.sort(byDistance);
        setPredictions(results);
        setOpen(results.length > 0);
        if (!results.length) setNotice('No matches on Google.');
      } catch {
        if (generation.current === requestId) setNotice('Google suggestions are unavailable.');
      } finally {
        if (generation.current === requestId) setLoading(false);
      }
    }, 300);

    return () => {
      window.clearTimeout(timer);
      generation.current++;
    };
  }, [value, focused, enabled]);

  async function selectPrediction(prediction: google.maps.places.PlacePrediction) {
    const requestId = ++generation.current;
    setOpen(false);
    setPredictions([]);
    setActive(-1);
    setLoading(true);
    setNotice('');
    // toPlace() carries the suggestion's token into fetchFields, ending that session.
    session.current = null;
    try {
      const place = prediction.toPlace();
      await place.fetchFields({ fields: PLACE_DETAIL_FIELDS });
      if (generation.current !== requestId) return;
      onSelect(place, place.displayName || prediction.mainText?.text || value);
    } catch {
      if (generation.current === requestId) setNotice('Could not load this place. Try selecting it again.');
    } finally {
      if (generation.current === requestId) setLoading(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && predictions.length) {
      event.preventDefault();
      setOpen(true);
      setActive((current) =>
        event.key === 'ArrowDown'
          ? (current + 1) % predictions.length
          : current <= 0
            ? predictions.length - 1
            : current - 1,
      );
    } else if (event.key === 'Enter' && open && active >= 0 && predictions[active]) {
      event.preventDefault();
      void selectPrediction(predictions[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      generation.current++;
      setOpen(false);
      setLoading(false);
      setActive(-1);
    }
  }

  return (
    <div className="space-y-2">
      <div className="relative">
        <Input
          id={id}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
          aria-describedby={notice ? `${id}-notice` : undefined}
          autoComplete="off"
          autoFocus={autoFocus}
          maxLength={200}
          placeholder={placeholder ?? 'Search your business on Google'}
          value={value}
          onFocus={() => {
            setFocused(true);
            void requestApproxLocation();
          }}
          onBlur={() => {
            generation.current++;
            session.current = null;
            setFocused(false);
            setOpen(false);
            setLoading(false);
          }}
          onChange={(event) => {
            generation.current++;
            setPredictions([]);
            setOpen(false);
            setActive(-1);
            setLoading(false);
            onChange(event.target.value);
          }}
          onKeyDown={handleKeyDown}
        />
        {open && predictions.length > 0 && (
          <div className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-xl border border-border bg-white shadow-lg">
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label="Businesses"
              className="max-h-64 overflow-y-auto"
            >
              {predictions.map((prediction, index) => (
                <button
                  key={prediction.placeId}
                  id={`${listId}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={active === index}
                  tabIndex={-1}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => void selectPrediction(prediction)}
                  className={cn(
                    'block w-full px-3 py-2.5 text-left text-sm hover:bg-muted',
                    active === index && 'bg-muted',
                  )}
                >
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="font-medium">{prediction.mainText?.text || prediction.text.text}</span>
                    {prediction.distanceMeters != null && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatDistance(prediction.distanceMeters)}
                      </span>
                    )}
                  </span>
                  {prediction.secondaryText?.text && (
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {prediction.secondaryText.text}
                    </span>
                  )}
                </button>
              ))}
            </div>
            <p
              translate="no"
              className="border-t border-border px-3 py-2 text-right text-xs whitespace-nowrap text-[#5e5e5e]"
            >
              Google Maps
            </p>
          </div>
        )}
      </div>
      {notice && (
        <p id={`${id}-notice`} role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      <span className="sr-only" role="status">
        {loading
          ? 'Searching…'
          : open
            ? `${predictions.length} suggestions available. Use the arrow keys to choose.`
            : ''}
      </span>
    </div>
  );
}
