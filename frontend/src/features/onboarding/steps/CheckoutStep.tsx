import {
  Calculator,
  Camera,
  Check,
  Globe,
  MapPin,
  MessageCircle,
  Phone,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { FEATURES, formatRupees, type FeatureId } from '@shared/features';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { FeatureStatus } from '../billingApi';

const ICONS: Record<FeatureId, LucideIcon> = {
  calling: Phone,
  whatsapp: MessageCircle,
  website: Globe,
  instagram: Camera,
  google_business: MapPin,
  social_content: Sparkles,
  accountant: Calculator,
};

const dateFormat = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });

interface CheckoutStepProps {
  /** Server view (active / paid through); null while loading. */
  statuses: FeatureStatus[] | null;
  selected: ReadonlySet<FeatureId>;
  toggle: (id: FeatureId) => void;
  /** Shown under the Website card. */
  websiteAddress: string;
}

export function CheckoutStep({ statuses, selected, toggle, websiteAddress }: CheckoutStepProps) {
  if (!statuses) return <Skeleton className="h-96 w-full rounded-xl" />;
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const total = FEATURES.filter((f) => selected.has(f.id)).reduce((sum, f) => sum + f.priceMinor, 0);

  return (
    <div className="space-y-4">
      <div role="group" aria-label="Features" className="space-y-2">
        {FEATURES.map((feature) => {
          const status = byId.get(feature.id);
          const active = !!status?.active;
          const disabled = !!feature.comingSoon;
          const checked = selected.has(feature.id);
          const Icon = ICONS[feature.id];
          return (
            <button
              key={feature.id}
              type="button"
              role="checkbox"
              aria-checked={checked}
              aria-disabled={disabled}
              disabled={disabled}
              onClick={() => toggle(feature.id)}
              className={cn(
                'flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors',
                checked ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50',
                disabled && 'cursor-not-allowed opacity-60 hover:bg-transparent',
              )}
            >
              <span
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center rounded-md border',
                  checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border',
                )}
              >
                {checked && <Check className="size-3.5" aria-hidden="true" />}
              </span>
              <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                  {feature.name}
                  {feature.comingSoon && <Badge variant="outline">Coming soon</Badge>}
                  {active && status?.paidThrough && (
                    <Badge variant="outline">
                      Active till {dateFormat.format(new Date(status.paidThrough))}
                    </Badge>
                  )}
                </span>
                <span className="block truncate text-xs text-muted-foreground">
                  {feature.id === 'website' ? websiteAddress : feature.description}
                </span>
              </span>
              <span className="shrink-0 text-sm font-semibold tabular-nums">
                {formatRupees(feature.priceMinor)}
                <span className="text-xs font-normal text-muted-foreground">/mo</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between border-t border-border pt-4 text-sm">
        <span className="text-muted-foreground">
          {selected.size
            ? `${selected.size} selected, billed for 30 days`
            : 'Bookings, customers and staff are free'}
        </span>
        <span className="text-base font-semibold tabular-nums">{formatRupees(total)}</span>
      </div>
    </div>
  );
}
