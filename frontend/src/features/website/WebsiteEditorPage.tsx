import { useState, type ReactNode } from 'react';
import { Check, ExternalLink, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  apiErrorMessage,
  useUpdateSlug,
  useUpdateWebsite,
  useWebsiteSettings,
  type GalleryItem,
  type HoursItem,
  type ServiceItem,
  type WebsiteSettings,
} from './api';
import { isReservedSlug, isValidSlugShape, siteUrl } from './tenant';
import { useIndustryLabels } from '@/lib/labels';

const HEX = /^#[0-9a-fA-F]{6}$/;

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function slugProblem(slug: string): string | null {
  if (!slug) return null;
  if (!isValidSlugShape(slug)) return 'Use 3–16 lowercase letters, numbers or single hyphens.';
  if (isReservedSlug(slug)) return 'That address is reserved. Try another.';
  return null;
}

function SlugCard({ settings }: { settings: WebsiteSettings }) {
  const labels = useIndustryLabels();
  const [slug, setSlug] = useState(settings.slug ?? '');
  const mutation = useUpdateSlug();
  const value = slug.trim().toLowerCase();
  const problem = slugProblem(value);
  const unchanged = value === (settings.slug ?? '');

  return (
    <Card>
      <CardHeader>
        <CardTitle>Web address</CardTitle>
        <CardDescription>
          Where {labels.customers.toLowerCase()} find your site. Changing it breaks links you have already
          shared.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!problem && value && !unchanged) mutation.mutate(value);
          }}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="flex flex-1 items-center rounded-[0.75rem] border border-input focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
              <input
                id="website-slug"
                aria-label="Web address"
                value={slug}
                onChange={(event) => {
                  setSlug(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
                  mutation.reset();
                }}
                placeholder="yourbusiness"
                maxLength={16}
                aria-invalid={Boolean(problem)}
                className="h-11 min-w-0 flex-1 bg-transparent px-3 text-base outline-none sm:h-9 md:text-sm"
              />
              <span className="pr-3 text-sm text-muted-foreground">.{settings.appDomain}</span>
            </div>
            <Button type="submit" disabled={!value || Boolean(problem) || unchanged || mutation.isPending}>
              {mutation.isPending ? 'Saving…' : 'Save address'}
            </Button>
          </div>
          {problem ? (
            <p className="text-xs text-destructive">{problem}</p>
          ) : mutation.isError ? (
            <p className="text-xs text-destructive">{apiErrorMessage(mutation.error)}</p>
          ) : mutation.isSuccess ? (
            <p className="flex items-center gap-1 text-xs text-muted-foreground">
              <Check className="size-3.5" /> Address saved.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Also available at {window.location.origin}/s/{value || 'yourbusiness'}
            </p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

function PublishCard({ settings }: { settings: WebsiteSettings }) {
  const mutation = useUpdateWebsite();
  const published = settings.website.published;
  const url = settings.slug ? siteUrl(settings.slug) : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Status
          <Badge variant={published ? 'default' : 'secondary'}>{published ? 'Live' : 'Draft'}</Badge>
        </CardTitle>
        <CardDescription>
          {published
            ? 'Your site is visible to everyone with the link.'
            : 'Only you can see this until you publish.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-3 text-sm font-medium">
            <Switch
              checked={published}
              disabled={mutation.isPending || (!settings.slug && !published)}
              onCheckedChange={(checked) => mutation.mutate({ published: checked })}
            />
            Published
          </label>
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
            >
              View site
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          )}
        </div>
        {!settings.slug && (
          <p className="text-xs text-muted-foreground">Choose a web address before publishing.</p>
        )}
        {mutation.isError && <p className="text-xs text-destructive">{apiErrorMessage(mutation.error)}</p>}
      </CardContent>
    </Card>
  );
}

/** A small repeating-row editor for services, hours and gallery. */
function RowList<T>({
  rows,
  onChange,
  empty,
  addLabel,
  blank,
  max,
  render,
}: {
  rows: T[];
  onChange: (rows: T[]) => void;
  empty: string;
  addLabel: string;
  blank: T;
  max: number;
  render: (row: T, update: (patch: Partial<T>) => void, index: number) => ReactNode;
}) {
  return (
    <div className="space-y-3">
      {rows.length === 0 && <p className="text-sm text-muted-foreground">{empty}</p>}
      {rows.map((row, index) => (
        <div key={index} className="flex items-start gap-2">
          <div className="grid flex-1 gap-2 sm:grid-cols-2">
            {render(
              row,
              (patch) => onChange(rows.map((r, i) => (i === index ? { ...r, ...patch } : r))),
              index,
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Remove"
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      {rows.length < max && (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rows, blank])}>
          <Plus />
          {addLabel}
        </Button>
      )}
    </div>
  );
}

function ContentForm({ settings }: { settings: WebsiteSettings }) {
  const { website, business } = settings;
  const labels = useIndustryLabels();
  const [headline, setHeadline] = useState(website.headline ?? '');
  const [tagline, setTagline] = useState(website.tagline ?? '');
  const [about, setAbout] = useState(business.about ?? '');
  const [brandColor, setBrandColor] = useState(business.brandColor ?? '');
  const [logoUrl, setLogoUrl] = useState(business.logoUrl ?? '');
  const [services, setServices] = useState<ServiceItem[]>(website.services);
  const [hours, setHours] = useState<HoursItem[]>(website.hours);
  const [gallery, setGallery] = useState<GalleryItem[]>(website.gallery);
  const mutation = useUpdateWebsite();
  const colorInvalid = Boolean(brandColor) && !HEX.test(brandColor);

  function save() {
    mutation.mutate({
      headline: headline.trim() || null,
      tagline: tagline.trim() || null,
      about: about.trim() || null,
      brandColor: brandColor.trim() || null,
      publicLogoUrl: logoUrl.trim() || null,
      services: services
        .map((s) => ({ name: s.name.trim(), description: s.description?.trim() || undefined }))
        .filter((s) => s.name),
      hours: hours.map((h) => ({ days: h.days.trim(), time: h.time.trim() })).filter((h) => h.days),
      gallery: gallery
        .map((g) => ({ url: g.url.trim(), alt: g.alt?.trim() || undefined }))
        .filter((g) => g.url),
    });
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (!colorInvalid) save();
      }}
    >
      <Card>
        <CardHeader>
          <CardTitle>Content</CardTitle>
          <CardDescription>
            Name, phone and address come from your business profile ({business.name}
            {business.phone ? `, ${business.phone}` : ''}).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Field
            id="website-headline"
            label="Headline"
            hint="Shown large at the top. Defaults to your business name."
          >
            <Input
              id="website-headline"
              value={headline}
              maxLength={120}
              placeholder={business.name}
              onChange={(e) => setHeadline(e.target.value)}
            />
          </Field>
          <Field id="website-tagline" label="Tagline">
            <Input
              id="website-tagline"
              value={tagline}
              maxLength={300}
              placeholder="Friendly service, close to you."
              onChange={(e) => setTagline(e.target.value)}
            />
          </Field>
          <Field id="website-about" label={`About your ${labels.business.toLowerCase()}`}>
            <Textarea
              id="website-about"
              value={about}
              maxLength={4000}
              rows={5}
              placeholder={`Tell ${labels.customers.toLowerCase()} who you are and why they should choose you.`}
              onChange={(e) => setAbout(e.target.value)}
            />
          </Field>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field id="website-color" label="Brand colour" hint="Hex, e.g. #405ce6.">
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  aria-label="Pick brand colour"
                  value={HEX.test(brandColor) ? brandColor : '#405ce6'}
                  onChange={(e) => setBrandColor(e.target.value)}
                  className="size-9 shrink-0 cursor-pointer rounded-lg border border-input bg-transparent p-1"
                />
                <Input
                  id="website-color"
                  value={brandColor}
                  placeholder="#405ce6"
                  maxLength={7}
                  aria-invalid={colorInvalid}
                  onChange={(e) => setBrandColor(e.target.value)}
                />
              </div>
            </Field>
            <Field id="website-logo" label="Logo URL">
              <Input
                id="website-logo"
                type="url"
                value={logoUrl}
                placeholder="https://…"
                onChange={(e) => setLogoUrl(e.target.value)}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{labels.services}</CardTitle>
          <CardDescription>
            What you offer, shown as cards. When your {labels.services.toLowerCase()} catalog has entries, the
            site shows those (with duration and price) instead.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <RowList
            rows={services}
            onChange={setServices}
            blank={{ name: '', description: '' }}
            max={24}
            empty={`No ${labels.services.toLowerCase()} yet.`}
            addLabel={`Add ${labels.service.toLowerCase()}`}
            render={(row, update, index) => (
              <>
                <Input
                  aria-label={`${labels.service} ${index + 1} name`}
                  value={row.name}
                  maxLength={120}
                  placeholder="Consultation"
                  onChange={(e) => update({ name: e.target.value })}
                />
                <Input
                  aria-label={`${labels.service} ${index + 1} description`}
                  value={row.description ?? ''}
                  maxLength={400}
                  placeholder="Short description (optional)"
                  onChange={(e) => update({ description: e.target.value })}
                />
              </>
            )}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Opening hours</CardTitle>
          <CardDescription>Leave the time empty to show “Closed”.</CardDescription>
        </CardHeader>
        <CardContent>
          <RowList
            rows={hours}
            onChange={setHours}
            blank={{ days: '', time: '' }}
            max={14}
            empty="No hours yet."
            addLabel="Add row"
            render={(row, update, index) => (
              <>
                <Input
                  aria-label={`Hours row ${index + 1} days`}
                  value={row.days}
                  maxLength={60}
                  placeholder="Mon – Sat"
                  onChange={(e) => update({ days: e.target.value })}
                />
                <Input
                  aria-label={`Hours row ${index + 1} time`}
                  value={row.time}
                  maxLength={80}
                  placeholder="9:00 am – 7:00 pm"
                  onChange={(e) => update({ time: e.target.value })}
                />
              </>
            )}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Gallery</CardTitle>
          <CardDescription>Photo links (https) of your place and work.</CardDescription>
        </CardHeader>
        <CardContent>
          <RowList
            rows={gallery}
            onChange={setGallery}
            blank={{ url: '', alt: '' }}
            max={24}
            empty="No photos yet."
            addLabel="Add photo"
            render={(row, update, index) => (
              <>
                <Input
                  aria-label={`Photo ${index + 1} URL`}
                  type="url"
                  value={row.url}
                  placeholder="https://…"
                  onChange={(e) => update({ url: e.target.value })}
                />
                <Input
                  aria-label={`Photo ${index + 1} description`}
                  value={row.alt ?? ''}
                  maxLength={200}
                  placeholder="Description (optional)"
                  onChange={(e) => update({ alt: e.target.value })}
                />
              </>
            )}
          />
        </CardContent>
      </Card>

      <div className="flex items-center gap-3">
        <Button type="submit" disabled={mutation.isPending || colorInvalid}>
          {mutation.isPending ? 'Saving…' : 'Save changes'}
        </Button>
        {mutation.isError && <p className="text-sm text-destructive">{apiErrorMessage(mutation.error)}</p>}
        {mutation.isSuccess && (
          <p className="flex items-center gap-1 text-sm text-muted-foreground">
            <Check className="size-4" /> Saved
            {settings.website.published ? ' and live.' : '.'}
          </p>
        )}
      </div>
    </form>
  );
}

/** Business-side editor for the public website. Render inside the signed-in app layout at /website. */
export default function WebsiteEditorPage() {
  const query = useWebsiteSettings();

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Website</h1>
        <p className="text-sm text-muted-foreground">
          A simple public page for your business, published on your own web address.
        </p>
      </div>
      {query.isPending ? (
        <div className="space-y-4">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : query.isError ? (
        <Card>
          <CardContent className="space-y-3 py-6">
            <p className="text-sm text-destructive">
              {apiErrorMessage(query.error, 'Could not load your website.')}
            </p>
            <Button variant="outline" size="sm" onClick={() => query.refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-6 md:grid-cols-2">
            <PublishCard settings={query.data} />
            <SlugCard settings={query.data} />
          </div>
          <ContentForm settings={query.data} />
        </>
      )}
    </div>
  );
}
