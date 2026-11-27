import { useQuery } from '@tanstack/react-query';
import { Phone } from 'lucide-react';
import { useBusiness } from '@/features/business';
import { phoneNumberApi } from '@/features/onboarding/phoneNumberApi';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/** "+912264232444" → "+91 22 6423 2444"; other numbers are shown as stored. */
export function formatPhoneNumber(e164: string) {
  const india = /^\+91(\d{2})(\d{4})(\d{4})$/.exec(e164);
  if (india) return `+91 ${india[1]} ${india[2]} ${india[3]}`;
  return e164;
}

/** The business's phone number in the app header (shares the setup screen's query cache). */
export function BusinessPhoneBadge() {
  const { profile } = useBusiness();
  const { data } = useQuery({
    queryKey: ['calling-number', 'status'],
    queryFn: phoneNumberApi.status,
    enabled: !!profile?.business,
    staleTime: 60_000,
    retry: false,
  });
  const number = data?.number;
  if (!number || number.status === 'FAILED') return null;

  const active = number.status === 'ACTIVE';
  const display = formatPhoneNumber(number.phoneNumber);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={active ? `tel:${number.phoneNumber}` : undefined}
            className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-white px-2.5 py-1 text-xs font-medium tabular-nums text-foreground transition-colors hover:bg-muted lg:inline-flex"
            aria-label={
              active ? `Business phone number ${display}` : `Business phone number ${display}, being set up`
            }
          />
        }
      >
        <Phone
          className={`size-3.5 ${active ? 'text-primary' : 'text-muted-foreground'}`}
          aria-hidden="true"
        />
        {display}
        {!active && <span className="text-muted-foreground">· setting up</span>}
      </TooltipTrigger>
      <TooltipContent>
        {active ? 'Your business number — customers can call it' : 'Your number is being set up'}
      </TooltipContent>
    </Tooltip>
  );
}
