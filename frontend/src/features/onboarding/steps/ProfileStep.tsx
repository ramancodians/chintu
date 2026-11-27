import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, RotateCw } from 'lucide-react';
import { businessProfilerApi, knowledgeBaseApi, type BusinessProfile } from '@chintu/core';
import { getIndustry } from '@shared/industries';
import Markdown from '@/components/Markdown';
import { cn } from '@/lib/utils';
import { hoursFromPlaces, servicesFromTemplate, type OnboardingForm } from '../form';
import type { StepProps } from './types';

const STAGES = [
  { id: 'google', label: 'Google' },
  { id: 'website', label: 'Website' },
  { id: 'listings', label: 'Web search' },
  { id: 'merge', label: 'Profile' },
] as const;

const stripFrontmatter = (markdown: string) => markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

/** Patch for form fields that are still empty, from a finished profile. */
function fillFromProfile(form: OnboardingForm, p: BusinessProfile): Partial<OnboardingForm> {
  const patch: Partial<OnboardingForm> = { profileHours: hoursFromPlaces(p.hours?.periods) };
  if (!form.phone.trim() && p.phones[0]) patch.phone = p.phones[0];
  if (!form.address.trim() && p.address?.formatted) patch.address = p.address.formatted;
  if (!form.website.trim() && p.website) patch.website = p.website;
  if (!form.email.trim() && p.emails[0]) patch.email = p.emails[0];
  const industry = getIndustry(p.industry);
  if (form.industry === getIndustry(null).id && industry.id !== form.industry) {
    patch.industry = industry.id;
    patch.services = servicesFromTemplate(industry);
  }
  return patch;
}

/** Step 2: build the business profile for the place picked on step 1 and show the generated note. */
export function ProfileStep({ form, update }: StepProps) {
  const placeId = form.place?.id;
  if (!placeId) return <p className="text-sm text-muted-foreground">No Google listing picked.</p>;
  return <ProfileBuilder key={placeId} placeId={placeId} form={form} update={update} />;
}

function ProfileBuilder({ placeId, form, update }: StepProps & { placeId: string }) {
  const [attempt, setAttempt] = useState(0);
  const start = useQuery({
    queryKey: ['business-profiler', 'start', placeId, attempt],
    queryFn: () => businessProfilerApi.startBusinessProfile(placeId, { refresh: attempt > 0 }),
    staleTime: Infinity,
    retry: false,
  });
  const profile = useQuery({
    queryKey: ['business-profiler', placeId, attempt],
    queryFn: () => businessProfilerApi.getBusinessProfile(placeId),
    enabled: start.isSuccess,
    retry: 1,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'DONE' || status === 'FAILED' ? false : 2_000;
    },
  });
  const data = profile.data;
  const done = data?.status === 'DONE';
  const note = useQuery({
    queryKey: ['knowledge-base', 'business-profile', placeId, data?.completedAt],
    queryFn: () => knowledgeBaseApi.getBusinessProfileNote(placeId),
    enabled: done,
    retry: 1,
  });

  // Fill empty form fields once per finished profile.
  const filled = useRef<string | null>(null);
  useEffect(() => {
    if (!done || !data || filled.current === data.completedAt) return;
    filled.current = data.completedAt;
    update(fillFromProfile(form, data));
  }, [done, data?.completedAt]);

  const failed = start.isError || profile.isError || data?.status === 'FAILED' || note.isError;
  if (failed) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border px-4 py-3 text-sm">
        <span className="text-muted-foreground">Couldn’t build your profile.</span>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
        >
          <RotateCw className="size-3.5" aria-hidden="true" />
          Retry
        </button>
      </div>
    );
  }

  if (note.data) {
    return (
      <div className="max-h-[28rem] overflow-y-auto rounded-xl border border-border px-5 py-4">
        <Markdown text={stripFrontmatter(note.data.markdown)} />
      </div>
    );
  }

  const stage = done ? 'merge' : ((data?.meta?.stage as string | undefined) ?? 'google');
  const current = Math.max(
    0,
    STAGES.findIndex((s) => s.id === stage),
  );
  return (
    <div role="status" aria-live="polite" className="rounded-xl border border-border px-4 py-5">
      <ol className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
        {STAGES.map((s, i) => (
          <li
            key={s.id}
            className={cn(
              'flex items-center gap-2',
              i < current
                ? 'text-foreground'
                : i === current
                  ? 'font-medium text-foreground'
                  : 'text-muted-foreground',
            )}
          >
            {i < current ? (
              <Check className="size-4 text-primary" aria-hidden="true" />
            ) : i === current ? (
              <span className="size-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            ) : (
              <span className="size-4 rounded-full border-2 border-border" />
            )}
            {s.label}
          </li>
        ))}
      </ol>
    </div>
  );
}
