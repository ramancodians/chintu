import type { FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { apiErrorMessage, useSubmitWebsiteInquiry } from './api';

const fieldClass =
  'w-full rounded-lg border border-black/15 bg-white px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--site-accent)]';

export function WebsiteInquiryForm({
  slug,
  booking,
  buttonLabel,
}: {
  slug: string;
  booking: boolean;
  buttonLabel: string;
}) {
  const [search] = useSearchParams();
  const submission = useSubmitWebsiteInquiry(slug);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submission.isPending || submission.isSuccess) return;
    const data = new FormData(event.currentTarget);
    const campaign = search.get('utm_campaign') ?? search.get('campaign');
    const requestedDate = data.get('requested_date');
    submission.mutate({
      name: String(data.get('name') ?? '').trim(),
      contact: String(data.get('contact') ?? '').trim(),
      message: String(data.get('message') ?? '').trim(),
      ...(typeof requestedDate === 'string' && requestedDate ? { requested_date: requestedDate } : {}),
      ...(campaign && /^[A-Za-z0-9_.-]{1,80}$/.test(campaign) ? { campaign } : {}),
    });
  }

  if (submission.isSuccess)
    return (
      <p role="status" className="mt-5 text-pretty text-sm text-[#3c4450]">
        {booking
          ? 'Booking request sent. The business will contact you to confirm a time.'
          : 'Inquiry sent. The business will contact you using the details you provided.'}
      </p>
    );

  return (
    <form onSubmit={submit} className="mt-7 w-full max-w-md space-y-4 text-left">
      <label className="block space-y-1.5 text-sm font-medium">
        <span>Name</span>
        <input name="name" autoComplete="name" required maxLength={120} className={fieldClass} />
      </label>
      <label className="block space-y-1.5 text-sm font-medium">
        <span>Phone or email</span>
        <input name="contact" required maxLength={254} className={fieldClass} />
        <span className="block text-xs font-normal text-[#5b6472]">
          Include the country code for phone numbers.
        </span>
      </label>
      {booking && (
        <label className="block space-y-1.5 text-sm font-medium">
          <span>Preferred date (optional)</span>
          <input name="requested_date" type="date" className={fieldClass} />
        </label>
      )}
      <label className="block space-y-1.5 text-sm font-medium">
        <span>{booking ? 'What would you like to book?' : 'How can we help?'}</span>
        <textarea name="message" rows={4} required maxLength={1500} className={fieldClass} />
      </label>
      {submission.isError && (
        <p role="alert" className="text-sm text-red-700">
          {apiErrorMessage(submission.error)}
        </p>
      )}
      <button
        type="submit"
        disabled={submission.isPending}
        className="inline-flex h-11 items-center rounded-full bg-[var(--site-accent)] px-5 text-sm font-semibold text-white disabled:opacity-60"
      >
        {submission.isPending ? 'Sending…' : buttonLabel}
      </button>
    </form>
  );
}
