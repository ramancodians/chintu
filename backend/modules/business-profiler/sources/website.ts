/**
 * The business's own website (URL from Google Places): homepage + up to MAX_SUBPAGES obvious same-site pages
 * (about / services / team / contact). Extracts description, emails, phones, social + directory links,
 * established year and JSON-LD, and keeps trimmed page text for the LLM merge. Every page keeps its URL.
 */
import { classifyUrl } from './directories';
import {
  findEmails,
  findEstablishedYear,
  findPhones,
  jsonLd,
  links,
  metaContent,
  pageTitle,
  visibleText,
} from './html';
import { fetchErrorReason, safeFetchText } from './net';

const MAX_SUBPAGES = 4;
const SUBPAGE_HINT =
  /\b(about|about-us|who-we-are|our-story|services|treatments|specialit|what-we-do|team|doctors|our-doctors|staff|contact|contact-us)\b/i;

export interface WebsitePage {
  url: string;
  fetchedAt: string;
  ok: boolean;
  note?: string;
  title?: string | null;
  description?: string | null;
  text?: string;
}

export interface WebsiteEvidence {
  rootUrl: string;
  pages: WebsitePage[];
  emails: Array<{ value: string; sourceUrl: string }>;
  phones: Array<{ value: string; sourceUrl: string }>;
  outboundListings: Array<{ kind: 'directory' | 'social'; source: string; url: string; sourceUrl: string }>;
  establishedYear: { value: number; sourceUrl: string } | null;
  structured: Array<{ sourceUrl: string; data: Record<string, unknown> }>;
}

function sameSite(a: URL, b: URL) {
  return a.hostname.replace(/^www\./, '') === b.hostname.replace(/^www\./, '');
}

function stripTracking(raw: string): string {
  const url = new URL(raw);
  for (const key of [...url.searchParams.keys()])
    if (/^utm_|^gclid$|^fbclid$/i.test(key)) url.searchParams.delete(key);
  url.hash = '';
  return url.toString();
}

export async function gatherWebsite(websiteUrl: string): Promise<WebsiteEvidence> {
  const rootUrl = stripTracking(websiteUrl);
  const evidence: WebsiteEvidence = {
    rootUrl,
    pages: [],
    emails: [],
    phones: [],
    outboundListings: [],
    establishedYear: null,
    structured: [],
  };
  const seenEmails = new Set<string>();
  const seenPhones = new Set<string>();
  const seenListings = new Set<string>();

  const absorb = (url: string, html: string) => {
    const text = visibleText(html, 6_000);
    evidence.pages.push({
      url,
      fetchedAt: new Date().toISOString(),
      ok: true,
      title: pageTitle(html),
      description: metaContent(html, 'description') ?? metaContent(html, 'og:description'),
      text,
    });
    const pageLinks = links(html, url);
    for (const link of pageLinks) {
      if (link.href.startsWith('mailto:')) {
        const email = safeDecode(link.href.slice(7).split('?')[0] ?? '')
          .trim()
          .toLowerCase();
        if (email.includes('@') && !seenEmails.has(email)) {
          seenEmails.add(email);
          evidence.emails.push({ value: email, sourceUrl: url });
        }
      } else if (link.href.startsWith('tel:')) {
        const phone = safeDecode(link.href.slice(4)).trim();
        const key = phone.replace(/\D/g, '');
        if (key.length >= 8 && !seenPhones.has(key)) {
          seenPhones.add(key);
          evidence.phones.push({ value: phone, sourceUrl: url });
        }
      } else {
        const kind = classifyUrl(link.href);
        if (kind && !seenListings.has(link.href)) {
          seenListings.add(link.href);
          evidence.outboundListings.push({ ...kind, url: link.href, sourceUrl: url });
        }
      }
    }
    for (const email of findEmails(text))
      if (!seenEmails.has(email)) {
        seenEmails.add(email);
        evidence.emails.push({ value: email, sourceUrl: url });
      }
    for (const phone of findPhones(text)) {
      const key = phone.replace(/\D/g, '');
      if (!seenPhones.has(key)) {
        seenPhones.add(key);
        evidence.phones.push({ value: phone, sourceUrl: url });
      }
    }
    const year = findEstablishedYear(text);
    if (year && !evidence.establishedYear) evidence.establishedYear = { value: year, sourceUrl: url };
    for (const data of jsonLd(html).slice(0, 5)) evidence.structured.push({ sourceUrl: url, data });
    return pageLinks;
  };

  let homepageLinks: ReturnType<typeof links>;
  let base: URL;
  try {
    const home = await safeFetchText(rootUrl);
    if (home.status >= 400) {
      evidence.pages.push({
        url: rootUrl,
        fetchedAt: home.fetchedAt,
        ok: false,
        note: `HTTP ${home.status}`,
      });
      return evidence;
    }
    base = new URL(home.finalUrl);
    homepageLinks = absorb(home.finalUrl, home.body);
  } catch (error) {
    evidence.pages.push({
      url: rootUrl,
      fetchedAt: new Date().toISOString(),
      ok: false,
      note: fetchErrorReason(error),
    });
    return evidence;
  }

  const candidates: string[] = [];
  for (const link of homepageLinks) {
    let url: URL;
    try {
      url = new URL(link.href);
    } catch {
      continue;
    }
    if (!sameSite(url, base) || !/^https?:$/.test(url.protocol)) continue;
    if (!SUBPAGE_HINT.test(url.pathname) && !SUBPAGE_HINT.test(link.text)) continue;
    url.hash = '';
    const href = url.toString();
    if (href === base.toString() || candidates.includes(href)) continue;
    candidates.push(href);
    if (candidates.length >= MAX_SUBPAGES) break;
  }

  await Promise.all(
    candidates.map(async (href) => {
      try {
        const page = await safeFetchText(href, { timeoutMs: 8_000 });
        if (page.status >= 400) {
          evidence.pages.push({
            url: href,
            fetchedAt: page.fetchedAt,
            ok: false,
            note: `HTTP ${page.status}`,
          });
          return;
        }
        absorb(page.finalUrl, page.body);
      } catch (error) {
        evidence.pages.push({
          url: href,
          fetchedAt: new Date().toISOString(),
          ok: false,
          note: fetchErrorReason(error),
        });
      }
    }),
  );
  return evidence;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
