import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ArrowLeft, ArrowRight, Clock } from 'lucide-react';
import { getIndustry } from '@shared/industries';
import { FEATURES, formatRupees, isFeatureId, type FeatureId } from '@shared/features';
import BrandMark from '@/components/BrandMark';
import { Button } from '@/components/ui/button';
import { siteUrl } from '@/features/website/routes';
import { businessApi, businessErrorMessage, useBusiness, type BusinessProfile } from '@/features/business';
import {
  basicsComplete,
  hoursFromTemplate,
  previewSlug,
  servicesFromTemplate,
  toHoursPayload,
  toServicesPayload,
  type OnboardingForm,
} from './form';
import { BasicsStep } from './steps/BasicsStep';
import { ProfileStep } from './steps/ProfileStep';
import { CheckoutStep } from './steps/CheckoutStep';
import { billingApi, payWithRazorpay } from './billingApi';
import { ConnectStep } from './steps/ConnectStep';
import { SetupStep } from './steps/SetupStep';

/** URL-driven: /onboarding?step=1..5. Index + 1 is the step number. */
const STEPS = [
  { title: 'Business basics', hint: 'Find your business on Google' },
  { title: 'Business profile', hint: 'What we found about you online' },
  { title: 'Choose your features', hint: 'Pick what your assistant can do. Change it any time.' },
  // One screen per feature paid for on step 3 (?step=4&feature=calling …).
  { title: 'Set up your features', hint: 'Finish each one so your assistant can use it' },
  { title: 'Connect your assistant', hint: 'Claude, ChatGPT, Codex or this browser' },
];

/** Highest step (1-based) whose prerequisites are met. */
function maxReachableStep(form: OnboardingForm, onboarded: boolean): number {
  if (!basicsComplete(form)) return 1;
  return onboarded ? 5 : 3;
}

/** `?step=` → 1..5, or 1 when missing/invalid. */
function parseStep(raw: string | null): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= STEPS.length ? n : 1;
}

function initialForm(profile: BusinessProfile | null): OnboardingForm {
  const business = profile?.business;
  const template = getIndustry(business?.industry ?? profile?.industry);
  return {
    place: null,
    // An existing business revisiting step 1 keeps its saved name instead of re-searching.
    manual: !!business?.name,
    name: business?.name ?? '',
    industry: template.id,
    phone: business?.phone ?? '',
    address: business?.address ?? '',
    website: '',
    email: '',
    profileHours: null,
    hours: hoursFromTemplate(template),
    services: servicesFromTemplate(template),
    publishWebsite: true,
  };
}

function OnboardingWizard() {
  const { profile, refresh } = useBusiness();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const onboarded = !!profile?.business?.onboardedAt;
  const [form, setForm] = useState(() => initialForm(profile));
  const rawStep = searchParams.get('step');
  // 0-based index; a step whose prerequisites are not met falls back to the earliest incomplete one.
  const step = Math.min(parseStep(rawStep), maxReachableStep(form, onboarded)) - 1;
  const goTo = useCallback((index: number) => setSearchParams({ step: String(index + 1) }), [setSearchParams]);
  const rawFeature = searchParams.get('feature');
  const setupFeature = rawFeature && isFeatureId(rawFeature) ? rawFeature : null;
  const goToFeature = useCallback(
    (id: FeatureId) => setSearchParams({ step: '4', feature: id }),
    [setSearchParams],
  );
  // The address may have changed during setup: reload the profile so the last step shows the live one.
  const finishSetup = useCallback(() => {
    void refresh().finally(() => goTo(4));
  }, [refresh, goTo]);

  // Keep the URL in sync when it was missing, invalid or ahead of the prerequisites.
  useEffect(() => {
    if (rawStep !== String(step + 1)) setSearchParams({ step: String(step + 1) }, { replace: true });
  }, [rawStep, step, setSearchParams]);

  const [websiteUrl, setWebsiteUrl] = useState<string | null>(() =>
    profile?.business?.slug ? siteUrl(profile.business.slug) : null,
  );
  const update = (patch: Partial<OnboardingForm>) => setForm((f) => ({ ...f, ...patch }));
  const template = getIndustry(form.industry);
  const queryClient = useQueryClient();

  const features = useQuery({ queryKey: ['billing', 'features'], queryFn: billingApi.features, retry: false });
  // New businesses start with the website picked (it used to be published for free during onboarding).
  const [selected, setSelected] = useState<Set<FeatureId>>(() => new Set(onboarded ? [] : ['website']));
  const toggle = (id: FeatureId) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const total = FEATURES.filter((f) => selected.has(f.id)).reduce((sum, f) => sum + f.priceMinor, 0);
  const [paymentNote, setPaymentNote] = useState<string | null>(null);

  const createBusiness = () =>
      businessApi.onboard({
        name: form.name.trim(),
        industry: form.industry,
        phone: form.phone.trim() || undefined,
        address: form.address.trim() || undefined,
        placeId: form.place?.id,
        website: form.website.trim() || undefined,
        email: form.email.trim() || undefined,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        // Google's opening hours when the profile found them, else the template's.
        hours: form.profileHours ?? toHoursPayload(form.hours),
        services: toServicesPayload(form.services),
        // The site goes live when the Website feature is paid for (backend publishes on activation).
        publishWebsite: false,
      });

  const submit = useMutation({
    mutationFn: async (pay: boolean) => {
      setPaymentNote(null);
      if (!onboarded) {
        const result = await createBusiness();
        const slug = result.website?.slug ?? result.profile?.business?.slug;
        setWebsiteUrl(result.website?.url ?? (slug ? siteUrl(slug) : null));
        await refresh();
      }
      if (!pay || !selected.size) return true;
      const order = await billingApi.checkout([...selected]);
      const paid = await payWithRazorpay(order);
      if (!paid) return false;
      const statuses = await billingApi.verify({
        orderId: paid.razorpay_order_id,
        paymentId: paid.razorpay_payment_id,
        signature: paid.razorpay_signature,
      });
      queryClient.setQueryData(['billing', 'features'], statuses);
      queryClient.invalidateQueries({ queryKey: ['calling-number'] });
      setSelected(new Set());
      return true;
    },
    onSuccess: (done) => {
      if (done) goTo(3);
      else setPaymentNote('Payment not completed. Your business is saved; pay now or continue free.');
    },
  });

  const canContinue = step !== 0 || basicsComplete(form);
  const next = () => (step === 2 ? submit.mutate(true) : goTo(Math.min(3, step + 1)));
  const checkoutLabel = submit.isPending
    ? 'Working…'
    : total > 0
      ? `${onboarded ? 'Pay' : 'Create business & pay'} ${formatRupees(total)}`
      : onboarded
        ? 'Continue'
        : 'Create my business';
  const progress = ((step + 1) / STEPS.length) * 100;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="mx-auto flex w-full max-w-2xl items-center justify-between px-6 py-5">
        <Link to="/" className="flex items-center gap-2.5">
          <BrandMark size={28} />
          <span className="text-sm font-semibold tracking-tight">D10 Lite</span>
        </Link>
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock className="size-3.5" aria-hidden="true" />
          Business MCP in ~5 min
        </span>
      </header>

      <main className="mx-auto w-full max-w-2xl flex-1 px-6 pb-16">
        <div className="mb-6 space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>
              Step {step + 1} of {STEPS.length}
            </span>
            <span>{STEPS[step]!.title}</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuemin={1}
            aria-valuemax={STEPS.length}
            aria-valuenow={step + 1}
          >
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-white px-6 py-7 shadow-sm sm:px-8">
          <h1 className="text-xl font-semibold tracking-tight">{STEPS[step]!.title}</h1>
          <p className="mt-1 mb-6 text-sm text-muted-foreground">{STEPS[step]!.hint}</p>

          {step === 0 && (
            <BasicsStep
              form={form}
              update={update}
              onIndustry={(id) => {
                const t = getIndustry(id);
                update({ industry: t.id, hours: hoursFromTemplate(t), services: servicesFromTemplate(t) });
              }}
            />
          )}
          {step === 1 && <ProfileStep form={form} update={update} />}
          {step === 2 && (
            <CheckoutStep
              statuses={features.data ?? (features.isError ? [] : null)}
              selected={selected}
              toggle={toggle}
              websiteAddress={(websiteUrl ?? siteUrl(previewSlug(form.name))).replace(/^https?:\/\//, '')}
            />
          )}
          {step === 3 && <SetupStep feature={setupFeature} goToFeature={goToFeature} onFinished={finishSetup} />}
          {step === 4 && (
            <ConnectStep
              template={template}
              websiteUrl={profile?.business?.slug ? siteUrl(profile.business.slug) : websiteUrl}
            />
          )}

          {submit.isError && step === 2 && (
            <div
              role="alert"
              className="mt-6 flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {businessErrorMessage(submit.error, 'Could not finish. Please try again.')}
            </div>
          )}
          {paymentNote && step === 2 && !submit.isPending && (
            <p role="status" className="mt-6 text-sm text-muted-foreground">
              {paymentNote}
            </p>
          )}

          <div className="mt-8 flex items-center justify-between gap-3">
            {step > 0 ? (
              <Button variant="ghost" onClick={() => goTo(step - 1)} disabled={submit.isPending}>
                <ArrowLeft />
                Back
              </Button>
            ) : (
              <span />
            )}
            {(step === 0 && !canContinue) || step === 3 ? (
              // The setup step renders its own actions.
              <span />
            ) : step < 3 ? (
              <div className="flex items-center gap-4">
                {step === 2 && total > 0 && (
                  <button
                    type="button"
                    disabled={submit.isPending}
                    onClick={() => submit.mutate(false)}
                    className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    {onboarded ? 'Skip' : 'Continue free'}
                  </button>
                )}
                <Button onClick={next} disabled={!canContinue || submit.isPending}>
                  {step === 2 ? checkoutLabel : 'Continue'}
                  <ArrowRight />
                </Button>
              </div>
            ) : (
              <Button onClick={() => navigate('/home')}>
                Go to dashboard
                <ArrowRight />
              </Button>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}

export default function OnboardingPage() {
  const { isLoading } = useBusiness();
  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <span className="size-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }
  return <OnboardingWizard />;
}
