import { useEffect, useState } from 'react';
import { MapPin } from 'lucide-react';
import { INDUSTRIES } from '@shared/industries';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { IndustryIcon } from '@/features/business';
import { googleMapsConfigured, loadGooglePlaces } from '@/lib/google-maps';
import { cn } from '@/lib/utils';
import PlaceAutocomplete from '../PlaceAutocomplete';
import type { StepProps } from './types';

/** Step 1: find the business on Google. The rest of the basics appear once a place is picked. */
export function BasicsStep({ form, update, onIndustry }: StepProps & { onIndustry: (id: string) => void }) {
  const [placesReady, setPlacesReady] = useState(false);
  const [placesFailed, setPlacesFailed] = useState(!googleMapsConfigured);
  const chosen = !!form.place || form.manual;

  useEffect(() => {
    if (chosen || placesReady || !googleMapsConfigured) return;
    let disposed = false;
    loadGooglePlaces()
      .then(() => !disposed && setPlacesReady(true))
      .catch(() => !disposed && setPlacesFailed(true));
    return () => {
      disposed = true;
    };
  }, [chosen, placesReady]);

  if (!chosen) {
    return (
      <div className="space-y-3">
        <Label htmlFor="ob-search">Business name</Label>
        <PlaceAutocomplete
          id="ob-search"
          autoFocus
          enabled={placesReady}
          value={form.name}
          onChange={(name) => update({ name })}
          onSelect={(place, name) =>
            update({
              place: { id: place.id, name, address: place.formattedAddress || '' },
              manual: false,
              name,
              phone: place.nationalPhoneNumber || place.internationalPhoneNumber || form.phone,
              address: place.formattedAddress || form.address,
              website: '',
              email: '',
              profileHours: null,
            })
          }
        />
        {placesFailed && (
          <p role="status" className="text-xs text-muted-foreground">
            Google suggestions are unavailable.
          </p>
        )}
        {form.name.trim().length >= 2 && (
          <button
            type="button"
            onClick={() => update({ manual: true })}
            className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Continue with “{form.name.trim()}”
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3 rounded-xl border border-border px-4 py-3">
        <span className="flex min-w-0 items-start gap-2.5">
          <MapPin className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">{form.place?.name ?? form.name}</span>
            {form.place?.address && (
              <span className="block truncate text-xs text-muted-foreground">{form.place.address}</span>
            )}
          </span>
        </span>
        <button
          type="button"
          onClick={() => update({ place: null, manual: false, profileHours: null })}
          className="shrink-0 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          Change
        </button>
      </div>

      <div className="space-y-2">
        <Label htmlFor="ob-name">Business name</Label>
        <Input
          id="ob-name"
          placeholder="e.g. Smile Dental, Glow Salon"
          value={form.name}
          onChange={(e) => update({ name: e.target.value })}
        />
      </div>

      <div className="space-y-2">
        <Label>What kind of business is it?</Label>
        <div className="grid gap-2 sm:grid-cols-2">
          {INDUSTRIES.map((t) => {
            const selected = t.id === form.industry;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onIndustry(t.id)}
                className={cn(
                  'flex items-start gap-3 rounded-xl border p-3 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
                  selected
                    ? 'border-primary bg-primary/5 ring-1 ring-primary'
                    : 'border-border hover:bg-muted/60',
                )}
              >
                <span
                  className={cn(
                    'flex size-9 shrink-0 items-center justify-center rounded-lg',
                    selected ? 'bg-primary text-primary-foreground' : 'bg-muted text-primary',
                  )}
                >
                  <IndustryIcon name={t.icon} className="size-4.5" />
                </span>
                <span>
                  <span className="block text-sm font-semibold">{t.name}</span>
                  <span className="block text-xs text-muted-foreground">{t.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="ob-phone">Phone</Label>
          <Input
            id="ob-phone"
            type="tel"
            placeholder="98765 43210"
            value={form.phone}
            onChange={(e) => update({ phone: e.target.value })}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="ob-address">City / address</Label>
          <Input
            id="ob-address"
            placeholder="Indiranagar, Bengaluru"
            value={form.address}
            onChange={(e) => update({ address: e.target.value })}
          />
        </div>
      </div>
    </div>
  );
}
