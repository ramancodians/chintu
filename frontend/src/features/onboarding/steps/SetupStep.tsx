import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ArrowRight, CheckCircle2, ExternalLink, FileUp, Loader2, Search } from 'lucide-react';
import { getFeature, type FeatureId } from '@shared/features';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { siteUrl } from '@/features/website/routes';
import { websiteApi } from '@/features/website/api';
import { MetaBusinessCard, WhatsAppWebCard } from '@/features/whatsapp/WhatsAppPage';
import { useBusiness } from '@/features/business';
import { phoneNumberApi, phoneNumberError } from '../phoneNumberApi';
import { setupApi, setupError, type FeatureSetupItem } from '../setupApi';

// Post-checkout setup: one screen per paid feature, in catalogue order. Each screen ends with its own
// primary action (submit / done); "Finish later" moves on and leaves the feature pending on the dashboard.

const setupKey = ['billing', 'setup'] as const;

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
    >
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      {message}
    </div>
  );
}

function Done({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-emerald-600/20 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800">
      <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

interface PanelProps {
  item: FeatureSetupItem;
  /** Marks the feature done on the server (validated there) and moves to the next one. */
  complete: (body?: Record<string, unknown>) => Promise<void>;
}

function FileField({
  id,
  label,
  file,
  onFile,
}: {
  id: string;
  label: string;
  file: File | null;
  onFile: (f: File | null) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <label
        htmlFor={id}
        className="flex cursor-pointer items-center gap-2 rounded-xl border border-dashed border-border px-3 py-2.5 text-sm hover:bg-muted/50"
      >
        <FileUp className="size-4 text-muted-foreground" aria-hidden="true" />
        <span className={cn('truncate', !file && 'text-muted-foreground')}>
          {file ? file.name : 'PDF, PNG or JPEG, up to 5 MB'}
        </span>
      </label>
      <input
        id={id}
        type="file"
        accept="application/pdf,image/png,image/jpeg"
        className="sr-only"
        onChange={(e) => onFile(e.target.files?.[0] ?? null)}
      />
    </div>
  );
}

function CallingSetup({ complete, item }: PanelProps) {
  const { profile } = useBusiness();
  const queryClient = useQueryClient();
  const statusKey = ['calling-number', 'status'] as const;
  const numberStatus = useQuery({ queryKey: statusKey, queryFn: phoneNumberApi.status, retry: false });
  const status = numberStatus.data;
  const company = status?.provisioningMode === 'company';
  const existing = useQuery({
    queryKey: ['calling-setup'],
    queryFn: setupApi.callingRequest,
    retry: false,
    enabled: !!status && !company && !status.number,
  });
  const [legalName, setLegalName] = useState(profile?.business?.name ?? '');
  const [docType, setDocType] = useState<'CERTIFICATE_OF_INCORPORATION' | 'UDYAM_REGISTRATION'>(
    'UDYAM_REGISTRATION',
  );
  const [registration, setRegistration] = useState<File | null>(null);
  const [gst, setGst] = useState<File | null>(null);
  const [pattern, setPattern] = useState('');
  const [searched, setSearched] = useState('');
  const [number, setNumber] = useState<string | null>(null);

  const numbers = useQuery({
    queryKey: ['calling-number', 'available', searched],
    queryFn: () => phoneNumberApi.available({ pattern: searched || undefined }),
    staleTime: 60_000,
    retry: false,
    enabled:
      !!status &&
      !status.number &&
      (company ? status.purchasesEnabled : existing.isSuccess && !existing.data),
  });

  const submit = useMutation({
    mutationFn: async () => {
      if (company && status) {
        if (!number) throw new Error('Select a number first.');
        try {
          const assigned = await phoneNumberApi.purchase(number);
          queryClient.setQueryData(statusKey, { ...status, number: assigned });
        } catch (error) {
          void queryClient.invalidateQueries({ queryKey: statusKey });
          throw error;
        }
        await complete();
        return;
      }
      const form = new FormData();
      form.append('legalBusinessName', legalName.trim());
      form.append('registrationDocumentType', docType);
      if (number) form.append('requestedNumber', number);
      form.append('registrationFile', registration!);
      form.append('gstFile', gst!);
      await setupApi.submitCalling(form);
      await queryClient.invalidateQueries({ queryKey: ['calling-setup'] });
      await complete();
    },
  });

  if (numberStatus.isLoading || existing.isLoading) return <Skeleton className="h-64 w-full rounded-xl" />;
  if (numberStatus.isError || existing.isError)
    return (
      <div className="space-y-3">
        <ErrorLine message="Calling setup could not be loaded." />
        <Button
          variant="outline"
          onClick={() => void (numberStatus.isError ? numberStatus.refetch() : existing.refetch())}
        >
          Retry
        </Button>
      </div>
    );
  if (status?.number?.status === 'ACTIVE')
    return (
      <div className="space-y-4">
        <Done>{status.number.phoneNumber} is assigned to this business.</Done>
        <ErrorLine
          message={submit.isError ? setupError(submit.error, 'Could not finish this step.') : null}
        />
        <ReadyDone item={{ ...item, ready: true }} complete={complete} label="Continue" pending="" />
      </div>
    );
  if (status?.number)
    return <ErrorLine message="A number request needs review. Contact support before retrying." />;
  if (company && !status.purchasesEnabled)
    return <ErrorLine message="Chintu number purchasing is awaiting carrier setup." />;
  if (existing.data)
    return (
      <div className="space-y-4">
        <Done>
          KYC submitted for {existing.data.legalBusinessName}
          {existing.data.requestedNumber ? ` with ${existing.data.requestedNumber} requested` : ''}. The
          carrier must approve it before purchase.
        </Done>
        <div className="flex justify-end">
          <Button onClick={() => void complete()}>
            Continue <ArrowRight />
          </Button>
        </div>
      </div>
    );

  const missingRequired = company
    ? number
      ? null
      : 'Select a number to continue.'
    : legalName.trim().length < 2
      ? 'Enter your legal business name to continue.'
      : !registration && !gst
        ? 'Attach your registration and GST certificates to continue.'
        : !registration
          ? 'Attach your registration certificate to continue.'
          : !gst
            ? 'Attach your GST certificate to continue.'
            : null;
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!missingRequired) submit.mutate();
      }}
    >
      {company ? (
        <p className="text-sm text-muted-foreground">
          Chintu uses the company registration for this business number.
        </p>
      ) : (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="legal-name">Legal business name</Label>
            <Input
              id="legal-name"
              value={legalName}
              onChange={(e) => setLegalName(e.target.value)}
              maxLength={100}
            />
          </div>

          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium">Registration certificate</legend>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['UDYAM_REGISTRATION', 'Udyam registration'],
                  ['CERTIFICATE_OF_INCORPORATION', 'Certificate of incorporation'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={docType === value}
                  onClick={() => setDocType(value)}
                  className={cn(
                    'rounded-xl border px-3 py-2 text-left text-sm',
                    docType === value
                      ? 'border-primary bg-primary/5 font-medium'
                      : 'border-border hover:bg-muted/50',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <FileField
              id="registration-file"
              label="Registration certificate"
              file={registration}
              onFile={setRegistration}
            />
            <FileField id="gst-file" label="GST certificate" file={gst} onFile={setGst} />
          </div>
        </>
      )}

      <div className="space-y-2">
        <Label htmlFor="number-pattern">Pick your number</Label>
        <div className="flex gap-2">
          <Input
            id="number-pattern"
            inputMode="numeric"
            placeholder="Starts with, e.g. 22"
            value={pattern}
            disabled={submit.isPending}
            onChange={(e) => setPattern(e.target.value.replace(/\D/g, '').slice(0, 10))}
          />
          <Button
            type="button"
            variant="outline"
            aria-label="Search numbers"
            disabled={submit.isPending}
            onClick={() => {
              setNumber(null);
              if (searched === pattern) void numbers.refetch();
              else setSearched(pattern);
            }}
          >
            <Search />
          </Button>
        </div>
        {numbers.isLoading ? (
          <Skeleton className="h-28 w-full rounded-xl" />
        ) : numbers.isError ? (
          <ErrorLine message={phoneNumberError(numbers.error, 'Numbers could not be loaded.').message} />
        ) : (numbers.data ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">No numbers found. Try another prefix.</p>
        ) : (
          <div
            role="radiogroup"
            aria-label="Available numbers"
            className="grid max-h-48 gap-1.5 overflow-y-auto sm:grid-cols-2"
          >
            {(numbers.data ?? []).map((n) => (
              <button
                key={n.number}
                type="button"
                role="radio"
                aria-checked={number === n.number}
                disabled={submit.isPending}
                onClick={() => setNumber(n.number)}
                className={cn(
                  'flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left',
                  number === n.number ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50',
                )}
              >
                <span className="font-mono text-sm font-semibold">{n.number}</span>
                <span className="truncate text-xs text-muted-foreground">{n.city ?? n.region ?? ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <ErrorLine
        message={
          submit.isError
            ? setupError(
                submit.error,
                company ? 'The number could not be assigned.' : 'Your documents could not be submitted.',
              )
            : null
        }
      />
      <div className="flex flex-wrap items-center justify-end gap-3">
        {missingRequired && (
          <p id="calling-setup-required" role="status" className="text-sm text-muted-foreground">
            {missingRequired}
          </p>
        )}
        <button
          className={buttonVariants()}
          type="submit"
          disabled={Boolean(missingRequired) || submit.isPending}
          aria-describedby={missingRequired ? 'calling-setup-required' : undefined}
        >
          {submit.isPending ? <Loader2 className="animate-spin" /> : null}
          {company
            ? submit.isPending
              ? 'Assigning…'
              : 'Assign selected number'
            : submit.isPending
              ? 'Submitting…'
              : 'Submit KYC'}
        </button>
      </div>
    </form>
  );
}

function ReadyDone({ item, complete, label, pending }: PanelProps & { label: string; pending: string }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="space-y-3">
      <ErrorLine message={error} />
      <div className="flex items-center justify-end gap-3">
        {!item.ready && <span className="text-xs text-muted-foreground">{pending}</span>}
        <Button
          disabled={!item.ready || busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await complete();
            } catch (e) {
              setError(setupError(e, 'Could not finish this step.'));
            } finally {
              setBusy(false);
            }
          }}
        >
          {label} <ArrowRight />
        </Button>
      </div>
    </div>
  );
}

function WhatsAppSetup(props: PanelProps) {
  const queryClient = useQueryClient();
  // The cards poll their own status; refresh the setup status so "Done" unlocks once connected.
  useEffect(() => {
    if (props.item.ready) return;
    const timer = window.setInterval(() => void queryClient.invalidateQueries({ queryKey: setupKey }), 3_000);
    return () => window.clearInterval(timer);
  }, [props.item.ready, queryClient]);
  return (
    <div className="space-y-4">
      <div className="grid gap-4">
        <WhatsAppWebCard />
        <MetaBusinessCard />
      </div>
      <ReadyDone {...props} label="Done" pending="Connect one of the two to continue" />
    </div>
  );
}

function WebsiteSetup(props: PanelProps) {
  const queryClient = useQueryClient();
  const site = useQuery({ queryKey: ['website', 'settings'], queryFn: websiteApi.get });
  const [slug, setSlug] = useState('');
  useEffect(() => {
    if (site.data?.slug) setSlug(site.data.slug);
  }, [site.data?.slug]);
  const save = useMutation({
    mutationFn: async () => {
      if (slug && slug !== site.data?.slug) await websiteApi.updateSlug(slug);
      if (!site.data?.website?.published) await websiteApi.update({ published: true });
      await queryClient.invalidateQueries({ queryKey: ['website', 'settings'] });
      await queryClient.invalidateQueries({ queryKey: setupKey });
    },
  });
  if (site.isLoading) return <Skeleton className="h-40 w-full rounded-xl" />;
  const url = site.data?.slug ? siteUrl(site.data.slug) : null;
  const published = !!site.data?.website?.published;
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="site-slug">Web address</Label>
        <div className="flex gap-2">
          <Input
            id="site-slug"
            value={slug}
            onChange={(e) =>
              setSlug(
                e.target.value
                  .toLowerCase()
                  .replace(/[^a-z0-9-]/g, '')
                  .slice(0, 16),
              )
            }
          />
          <Button variant="outline" disabled={save.isPending || !slug} onClick={() => save.mutate()}>
            {published && slug === site.data?.slug ? 'Saved' : published ? 'Save' : 'Publish'}
          </Button>
        </div>
      </div>
      {published && url && (
        <Done>
          Live at{' '}
          <a href={url} target="_blank" rel="noreferrer" className="font-medium underline">
            {url.replace(/^https?:\/\//, '')}
          </a>
        </Done>
      )}
      <ErrorLine message={save.isError ? setupError(save.error, 'The website could not be saved.') : null} />
      <ReadyDone
        {...props}
        item={{ ...props.item, ready: published }}
        label="Done"
        pending="Publish to continue"
      />
    </div>
  );
}

function GoogleSetup(props: PanelProps) {
  const { profile } = useBusiness();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const businessId = profile?.business?.id;
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Sign in with the Google account that manages your listing, then pick your location.
      </p>
      {props.item.ready ? (
        <Done>Google Business Profile connected.</Done>
      ) : (
        <Button
          variant="outline"
          disabled={busy || !businessId}
          onClick={async () => {
            const path = `/api/presence/google?business=${businessId}`;
            setBusy(true);
            setError(null);
            try {
              await setupApi.startGoogleSession(path);
              window.location.assign(path);
            } catch (e) {
              setError(setupError(e, 'Google sign-in could not start.'));
              setBusy(false);
            }
          }}
        >
          <ExternalLink /> Connect Google Business Profile
        </Button>
      )}
      <ErrorLine message={error} />
      <ReadyDone {...props} label="Done" pending="Connect your listing to continue" />
    </div>
  );
}

function SocialContentSetup({ complete }: PanelProps) {
  const { profile } = useBusiness();
  const [name, setName] = useState(profile?.business?.name ?? '');
  const [primary, setPrimary] = useState('#405ce6');
  const [secondary, setSecondary] = useState('#f59e0b');
  const [tone, setTone] = useState('Warm, friendly and professional');
  const save = useMutation({
    mutationFn: async () => {
      await setupApi.saveBrandKit({ name: name.trim(), colors: [primary, secondary], tone: tone.trim() });
      await complete();
    },
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="brand-name">Brand name</Label>
        <Input id="brand-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        {(
          [
            ['brand-primary', 'Primary colour', primary, setPrimary],
            ['brand-secondary', 'Accent colour', secondary, setSecondary],
          ] as const
        ).map(([id, label, value, set]) => (
          <div key={id} className="space-y-1.5">
            <Label htmlFor={id}>{label}</Label>
            <div className="flex items-center gap-2 rounded-xl border border-border px-2 py-1.5">
              <input
                id={id}
                type="color"
                value={value}
                onChange={(e) => set(e.target.value)}
                className="size-7 rounded"
              />
              <span className="font-mono text-xs">{value}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="brand-tone">Tone of voice</Label>
        <Input id="brand-tone" value={tone} onChange={(e) => setTone(e.target.value)} maxLength={200} />
      </div>
      <ErrorLine
        message={save.isError ? setupError(save.error, 'The brand kit could not be saved.') : null}
      />
      <div className="flex justify-end">
        <Button type="submit" disabled={!name.trim() || !tone.trim() || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save brand kit'} <ArrowRight />
        </Button>
      </div>
    </form>
  );
}

function AccountantSetup({ complete }: PanelProps) {
  const [gstin, setGstin] = useState('');
  const [noGst, setNoGst] = useState(false);
  const save = useMutation({
    mutationFn: () => complete(noGst ? { noGst: true } : { taxNumber: gstin.trim().toUpperCase() }),
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="gstin">GSTIN</Label>
        <Input
          id="gstin"
          placeholder="22AAAAA0000A1Z5"
          value={gstin}
          disabled={noGst}
          onChange={(e) =>
            setGstin(
              e.target.value
                .toUpperCase()
                .replace(/[^0-9A-Z]/g, '')
                .slice(0, 15),
            )
          }
        />
        <p className="text-xs text-muted-foreground">Printed on your invoices and receipts.</p>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={noGst} onChange={(e) => setNoGst(e.target.checked)} />
        My business is not GST registered
      </label>
      <ErrorLine message={save.isError ? setupError(save.error, 'Could not save your tax details.') : null} />
      <div className="flex justify-end">
        <Button type="submit" disabled={(!noGst && gstin.length !== 15) || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'} <ArrowRight />
        </Button>
      </div>
    </form>
  );
}

const PANELS: Partial<Record<FeatureId, { hint: string; Panel: (props: PanelProps) => ReactNode }>> = {
  calling: { hint: 'Carrier KYC and your business number', Panel: CallingSetup },
  whatsapp: { hint: 'Connect the number your customers message', Panel: WhatsAppSetup },
  website: { hint: 'Choose your address and go live', Panel: WebsiteSetup },
  google_business: { hint: 'Link your Google listing', Panel: GoogleSetup },
  social_content: { hint: 'Colours and voice for your posts and images', Panel: SocialContentSetup },
  accountant: { hint: 'Tax details for invoices', Panel: AccountantSetup },
};

/**
 * Walks the business's paid features one by one. `feature` (from the URL) picks the screen; otherwise the
 * first feature not yet set up and not skipped this visit. Calls `onFinished` when nothing is left.
 */
export function SetupStep({
  feature,
  goToFeature,
  onFinished,
}: {
  feature: FeatureId | null;
  goToFeature: (id: FeatureId) => void;
  onFinished: () => void;
}) {
  const queryClient = useQueryClient();
  const setup = useQuery({ queryKey: setupKey, queryFn: setupApi.status, retry: false });
  const [skipped, setSkipped] = useState<FeatureId[]>([]);
  const items = (setup.data ?? []).filter((i) => PANELS[i.id]);
  const current =
    items.find((i) => i.id === feature) ??
    items.find((i) => !i.setupCompleted && !skipped.includes(i.id)) ??
    null;

  useEffect(() => {
    if (setup.isSuccess && !current) onFinished();
  }, [setup.isSuccess, current, onFinished]);

  if (setup.isLoading) return <Skeleton className="h-64 w-full rounded-xl" />;
  if (setup.isError) return <ErrorLine message={setupError(setup.error, 'Setup could not be loaded.')} />;
  if (!current) return null;

  const index = items.indexOf(current);
  const nextAfter = (id: FeatureId, done: FeatureSetupItem[]) => {
    const order = done.filter((i) => PANELS[i.id]);
    const after = order.slice(order.findIndex((i) => i.id === id) + 1);
    const next = after.find((i) => !i.setupCompleted && !skipped.includes(i.id));
    if (next) goToFeature(next.id);
    else onFinished();
  };
  const complete = async (body?: Record<string, unknown>) => {
    const next = await setupApi.complete(current.id, body);
    queryClient.setQueryData(setupKey, next);
    nextAfter(current.id, next);
  };
  const { Panel, hint } = PANELS[current.id]!;

  return (
    <div className="space-y-5">
      <div>
        <div className="flex gap-1.5" aria-hidden="true">
          {items.map((i, n) => (
            <span
              key={i.id}
              className={cn(
                'h-1 flex-1 rounded-full',
                i.setupCompleted ? 'bg-primary' : n === index ? 'bg-primary/50' : 'bg-muted',
              )}
            />
          ))}
        </div>
        <p className="mt-3 text-xs font-medium text-muted-foreground">
          {index + 1} of {items.length}
        </p>
        <h2 className="text-lg font-semibold tracking-tight">{getFeature(current.id)!.name}</h2>
        <p className="text-sm text-muted-foreground">{hint}</p>
      </div>

      <Panel key={current.id} item={current} complete={complete} />

      <div className="flex justify-start border-t border-border pt-4">
        <button
          type="button"
          onClick={() => {
            setSkipped((s) => [...s, current.id]);
            nextAfter(current.id, setup.data ?? []);
          }}
          className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          Finish later
        </button>
      </div>
    </div>
  );
}
