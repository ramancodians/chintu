import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { CalendarCheck, Clock, Mail, MapPin, Phone, Sparkles } from 'lucide-react';
import { resolveLabels } from '@shared/industries';
import { formatMoney } from '../payments/format';
import {
  isNotFound,
  usePublicSite,
  usePublicWebsiteCallToAction,
  type CatalogService,
  type PublicSite,
  type ServiceItem,
} from './api';
import { WebsiteInquiryForm } from './WebsiteInquiryForm';

const DEFAULT_ACCENT = '#405ce6';
const HEX = /^#[0-9a-fA-F]{6}$/;

function telHref(phone: string): string {
  return `tel:${phone.replace(/[^\d+]/g, '')}`;
}

function mapsHref(site: PublicSite): string | null {
  if (site.lat != null && site.lng != null) {
    return `https://www.google.com/maps/search/?api=1&query=${site.lat},${site.lng}`;
  }
  if (site.address)
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(site.address)}`;
  return null;
}

function isCatalogService(service: CatalogService | ServiceItem): service is CatalogService {
  return 'durationMinutes' in service || 'priceAmount' in service;
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

/** "45 min · ₹500" for catalog services; null when there is nothing to show. */
function serviceMeta(service: CatalogService | ServiceItem): string | null {
  if (!isCatalogService(service)) return null;
  const parts: string[] = [];
  if (service.durationMinutes) parts.push(formatDuration(service.durationMinutes));
  if (service.priceAmount === 0) parts.push('Free');
  else if (service.priceAmount != null)
    parts.push(formatMoney(service.priceAmount, service.currency ?? 'INR'));
  return parts.length ? parts.join(' · ') : null;
}

/** "Book an appointment", "Book a session"; plain "Book a time" for the generic "Booking". */
function bookHeading(booking: string): string {
  const word = booking.toLowerCase();
  if (word === 'booking') return 'Book a time';
  return `Book ${/^[aeiou]/.test(word) ? 'an' : 'a'} ${word}`;
}

function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0]?.toUpperCase())
      .join('') || 'D'
  );
}

/** Accent-coloured pill link: the site's primary call to action. */
function CallButton({ href, children, large }: { href: string; children: ReactNode; large?: boolean }) {
  return (
    <a
      href={href}
      className={`inline-flex items-center gap-2 rounded-full bg-[var(--site-accent)] font-semibold text-white shadow-sm transition-opacity hover:opacity-90 ${
        large ? 'h-12 px-6 text-base' : 'h-10 px-5 text-sm'
      }`}
    >
      <Phone className="size-4" aria-hidden="true" />
      {children}
    </a>
  );
}

function SectionHeading({ eyebrow, title }: { eyebrow: string; title: string }) {
  return (
    <div className="mb-8">
      <p className="text-xs font-semibold tracking-wider text-[var(--site-accent)] uppercase">{eyebrow}</p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h2>
    </div>
  );
}

function Logo({ site, size }: { site: PublicSite; size: number }) {
  if (site.logoUrl) {
    return (
      <img
        src={site.logoUrl}
        alt=""
        width={size}
        height={size}
        className="rounded-xl object-cover ring-1 ring-black/5"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex items-center justify-center rounded-xl bg-[var(--site-accent)] font-semibold text-white"
      style={{ width: size, height: size, fontSize: size * 0.38 }}
    >
      {initials(site.name)}
    </span>
  );
}

function SiteView({ site }: { site: PublicSite }) {
  const accent = site.brandColor && HEX.test(site.brandColor) ? site.brandColor : DEFAULT_ACCENT;
  const style = { '--site-accent': accent } as CSSProperties;
  const maps = mapsHref(site);
  const labels = resolveLabels(site.industry, site.labels);
  const cta = usePublicWebsiteCallToAction(site.slug).data;
  const hasForm = cta?.kind === 'INQUIRY' || cta?.kind === 'BOOKING_REQUEST';
  const callAction = cta?.kind === 'CALL' && cta.href ? cta.href : site.phone ? telHref(site.phone) : null;
  const actionHref = hasForm ? '#book' : cta?.kind === 'WHATSAPP' ? cta.href : callAction;
  const primaryLabel = cta?.label ?? 'Call us';

  useEffect(() => {
    document.title = site.headline ? `${site.name} | ${site.headline}` : site.name;
  }, [site.name, site.headline]);

  return (
    <div style={style} className="flex min-h-screen flex-col bg-white text-[#12171f]">
      <header className="sticky top-0 z-10 border-b border-black/5 bg-white/90 backdrop-blur">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-6 py-4">
          <a href="#top" className="flex min-w-0 items-center gap-2.5">
            <Logo site={site} size={36} />
            <span className="truncate text-base font-semibold tracking-tight">{site.name}</span>
          </a>
          {actionHref && (
            <a
              href={actionHref}
              className="rounded-full bg-[var(--site-accent)] px-5 py-2.5 text-sm font-semibold text-white"
            >
              {cta?.label ?? 'Call'}
            </a>
          )}
        </div>
      </header>

      <main id="top" className="flex-1">
        <section className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 pt-20 pb-20 text-center sm:pt-24">
          <Logo site={site} size={72} />
          <h1 className="mt-6 text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            {site.headline || site.name}
          </h1>
          {site.tagline && (
            <p className="mt-5 max-w-xl text-base text-pretty text-[#5b6472] sm:text-lg">{site.tagline}</p>
          )}
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            {actionHref &&
              (hasForm || cta?.kind === 'WHATSAPP' ? (
                <a
                  className="inline-flex h-12 items-center rounded-full bg-[var(--site-accent)] px-6 font-semibold text-white"
                  href={actionHref}
                >
                  {primaryLabel}
                </a>
              ) : (
                <CallButton href={actionHref} large>
                  {primaryLabel}
                </CallButton>
              ))}
            {maps && (
              <a
                href={maps}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-12 items-center gap-2 rounded-full border border-black/10 px-6 text-base font-medium transition-colors hover:bg-black/[0.03]"
              >
                <MapPin className="size-4" aria-hidden="true" />
                Get directions
              </a>
            )}
          </div>
        </section>

        {site.about && (
          <section className="border-t border-black/5">
            <div className="mx-auto w-full max-w-3xl px-6 py-16">
              <SectionHeading eyebrow="About" title={`Welcome to ${site.name}`} />
              <p className="text-base leading-relaxed whitespace-pre-line text-[#3c4450]">{site.about}</p>
            </div>
          </section>
        )}

        {site.services.length > 0 && (
          <section className="border-t border-black/5 bg-[#f8f9fb]">
            <div className="mx-auto w-full max-w-5xl px-6 py-16">
              <SectionHeading eyebrow={labels.services} title="How we can help" />
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {site.services.map((service, index) => {
                  const meta = serviceMeta(service);
                  return (
                    <div
                      key={`${service.name}-${index}`}
                      className="rounded-2xl bg-white p-5 ring-1 ring-black/5"
                    >
                      <span className="flex size-9 items-center justify-center rounded-lg bg-[var(--site-accent)]/10 text-[var(--site-accent)]">
                        <Sparkles className="size-4" aria-hidden="true" />
                      </span>
                      <h3 className="mt-4 text-base font-semibold">{service.name}</h3>
                      {meta && <p className="mt-1 text-sm font-medium text-[var(--site-accent)]">{meta}</p>}
                      {service.description && (
                        <p className="mt-1.5 text-sm text-[#5b6472]">{service.description}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        )}

        {site.gallery.length > 0 && (
          <section className="border-t border-black/5">
            <div className="mx-auto w-full max-w-5xl px-6 py-16">
              <SectionHeading eyebrow="Gallery" title={`Inside ${site.name}`} />
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {site.gallery.map((image, index) => (
                  <img
                    key={`${image.url}-${index}`}
                    src={image.url}
                    alt={image.alt ?? ''}
                    loading="lazy"
                    className="aspect-[4/3] w-full rounded-xl object-cover ring-1 ring-black/5"
                  />
                ))}
              </div>
            </div>
          </section>
        )}

        <section className="border-t border-black/5 bg-[#f8f9fb]">
          <div className="mx-auto grid w-full max-w-5xl gap-10 px-6 py-16 md:grid-cols-2">
            <div>
              <SectionHeading eyebrow="Hours" title="When we're open" />
              {site.hours.length > 0 ? (
                <dl className="divide-y divide-black/5 rounded-2xl bg-white ring-1 ring-black/5">
                  {site.hours.map((row, index) => (
                    <div
                      key={`${row.days}-${index}`}
                      className="flex items-center justify-between gap-4 px-5 py-3.5"
                    >
                      <dt className="flex items-center gap-2 text-sm font-medium">
                        <Clock className="size-4 text-[#8a93a0]" aria-hidden="true" />
                        {row.days}
                      </dt>
                      <dd className="text-right text-sm text-[#5b6472]">{row.time || 'Closed'}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-sm text-[#5b6472]">Call us for today&apos;s timings.</p>
              )}
              {Boolean(site.specialHours?.length) && (
                <dl className="mt-4 space-y-2 rounded-2xl bg-white px-5 py-3 text-sm ring-1 ring-black/5">
                  {site.specialHours?.map((day) => (
                    <div key={day.localDate}>
                      <dt className="font-medium">
                        <time dateTime={day.localDate}>
                          {new Intl.DateTimeFormat(undefined, {
                            dateStyle: 'medium',
                            timeZone: 'UTC',
                          }).format(new Date(`${day.localDate}T12:00:00Z`))}
                        </time>
                      </dt>
                      <dd className="text-[#5b6472]">
                        {day.windows.length
                          ? day.windows
                              .map(
                                (window) =>
                                  `${formatMinute(window.start_minute)}–${formatMinute(window.end_minute)}`,
                              )
                              .join(', ')
                          : 'Closed'}
                      </dd>
                      {day.notice && <dd className="text-pretty text-[#5b6472]">{day.notice}</dd>}
                    </div>
                  ))}
                </dl>
              )}
            </div>

            <div>
              <SectionHeading eyebrow="Contact" title="Visit us" />
              <ul className="space-y-4 text-sm">
                {site.address && (
                  <li className="flex gap-3">
                    <MapPin className="mt-0.5 size-4 shrink-0 text-[var(--site-accent)]" aria-hidden="true" />
                    <span className="whitespace-pre-line">
                      {site.address}
                      {maps && (
                        <>
                          <br />
                          <a
                            href={maps}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-medium text-[var(--site-accent)] hover:underline"
                          >
                            Open in Maps
                          </a>
                        </>
                      )}
                    </span>
                  </li>
                )}
                {site.phone && (
                  <li className="flex gap-3">
                    <Phone className="mt-0.5 size-4 shrink-0 text-[var(--site-accent)]" aria-hidden="true" />
                    <a href={telHref(site.phone)} className="hover:underline">
                      {site.phone}
                    </a>
                  </li>
                )}
                {site.email && (
                  <li className="flex gap-3">
                    <Mail className="mt-0.5 size-4 shrink-0 text-[var(--site-accent)]" aria-hidden="true" />
                    <a href={`mailto:${site.email}`} className="hover:underline">
                      {site.email}
                    </a>
                  </li>
                )}
              </ul>
            </div>
          </div>
        </section>

        <section id="book" className="border-t border-black/5">
          <div className="mx-auto flex w-full max-w-3xl flex-col items-center px-6 py-20 text-center">
            <span className="flex size-11 items-center justify-center rounded-xl bg-[var(--site-accent)]/10 text-[var(--site-accent)]">
              <CalendarCheck className="size-5" aria-hidden="true" />
            </span>
            <h2 className="mt-5 text-2xl font-semibold tracking-tight sm:text-3xl">
              {cta?.kind === 'INQUIRY' ? cta.label : bookHeading(labels.booking)}
            </h2>
            {hasForm && cta ? (
              <WebsiteInquiryForm
                slug={site.slug}
                booking={cta.kind === 'BOOKING_REQUEST'}
                buttonLabel={cta.label}
              />
            ) : (
              <>
                <p className="mt-3 max-w-md text-[#5b6472]">
                  {cta?.kind === 'WHATSAPP'
                    ? 'Message us to find a time that works for you.'
                    : callAction
                      ? 'Give us a call and we will find a time that works for you.'
                      : 'Online booking is coming soon.'}
                </p>
                {cta?.kind === 'WHATSAPP' && cta.href ? (
                  <a
                    href={cta.href}
                    className="mt-8 rounded-full bg-[var(--site-accent)] px-5 py-2.5 font-semibold text-white"
                  >
                    {cta.label}
                  </a>
                ) : (
                  callAction && (
                    <div className="mt-8">
                      <CallButton href={callAction} large>
                        {cta?.label ?? `Call ${site.phone}`}
                      </CallButton>
                    </div>
                  )
                )}
              </>
            )}
          </div>
        </section>
      </main>

      <footer className="border-t border-black/5">
        <div className="mx-auto flex w-full max-w-5xl flex-col items-center justify-between gap-2 px-6 py-6 text-xs text-[#8a93a0] sm:flex-row">
          <span>
            © {new Date().getFullYear()} {site.name}
          </span>
          <span>Powered by Chintu</span>
        </div>
      </footer>
    </div>
  );
}

function formatMinute(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function CenteredState({ title, body }: { title: string; body?: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-white px-6 text-center">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {body && <p className="mt-2 text-sm text-muted-foreground">{body}</p>}
      </div>
    </div>
  );
}

function NotFound() {
  useEffect(() => {
    document.title = 'Site not found';
  }, []);
  return (
    <div className="flex min-h-screen items-center justify-center bg-white px-6 text-center">
      <div className="max-w-sm">
        <p className="text-6xl font-semibold tracking-tight text-primary">404</p>
        <h1 className="mt-4 text-xl font-semibold tracking-tight">Site not found</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          There is no published business website at this address. Check the link, or contact the business
          directly.
        </p>
      </div>
    </div>
  );
}

/**
 * A business's public website. Pass `slug` on a tenant host (`<slug>.lvh.me`);
 * otherwise it is read from the `/s/:slug` route param.
 */
export default function PublicSitePage({ slug: slugProp }: { slug?: string }) {
  const params = useParams<{ slug: string }>();
  const slug = (slugProp ?? params.slug ?? '').toLowerCase();
  const query = usePublicSite(slug || undefined);

  if (!slug) return <NotFound />;
  if (query.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-white">
        <span className="size-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
      </div>
    );
  }
  if (query.isError) {
    return isNotFound(query.error) ? (
      <NotFound />
    ) : (
      <CenteredState title="This site is temporarily unavailable" body="Please try again in a moment." />
    );
  }
  return <SiteView site={query.data} />;
}
