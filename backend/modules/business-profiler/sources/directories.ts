/**
 * Directory / social listings. URLs come from the business website's own links and (when configured)
 * from the web-search source; this file classifies them and optionally fetches a listing page to keep
 * its title / description / JSON-LD as evidence. Directory search pages are NOT scraped: Justdial,
 * IndiaMART and Practo answer bots with empty pages, 403s or CAPTCHA shells (verified 2026-11-20),
 * and Google Search result pages are off limits.
 */
import { jsonLd, metaContent, pageTitle, visibleText } from './html';
import { fetchErrorReason, safeFetchText } from './net';

const DIRECTORY_HOSTS: Array<[source: string, pattern: RegExp]> = [
  ['practo', /(^|\.)practo\.com$/],
  ['justdial', /(^|\.)justdial\.com$/],
  ['indiamart', /(^|\.)indiamart\.com$/],
  ['sulekha', /(^|\.)sulekha\.com$/],
  ['yellowpages', /(^|\.)(yellowpages\.[a-z.]+|yellowbook\.com|yelp\.[a-z.]+)$/],
  ['lybrate', /(^|\.)lybrate\.com$/],
  ['clinicspots', /(^|\.)clinicspots\.com$/],
  ['tradeindia', /(^|\.)tradeindia\.com$/],
  ['urbanclap', /(^|\.)(urbancompany|urbanclap)\.com$/],
  ['magicpin', /(^|\.)magicpin\.in$/],
  ['zomato', /(^|\.)zomato\.com$/],
  ['tripadvisor', /(^|\.)tripadvisor\.[a-z.]+$/],
];

const SOCIAL_HOSTS: Array<[source: string, pattern: RegExp]> = [
  ['facebook', /(^|\.)(facebook\.com|fb\.com)$/],
  ['instagram', /(^|\.)instagram\.com$/],
  ['linkedin', /(^|\.)linkedin\.com$/],
  ['twitter', /(^|\.)(twitter\.com|x\.com)$/],
  ['youtube', /(^|\.)(youtube\.com|youtu\.be)$/],
  ['whatsapp', /(^|\.)(wa\.me|whatsapp\.com)$/],
  ['pinterest', /(^|\.)pinterest\.[a-z.]+$/],
];

/** Generic share / login / embed URLs that are not the business's own page. */
const NOT_A_PROFILE = /\/(sharer|share|intent|dialog|plugins|login|embed|hashtag|search)(\/|\.php|\?|$)/i;

export function classifyUrl(raw: string): { kind: 'directory' | 'social'; source: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase();
  if (NOT_A_PROFILE.test(url.pathname + url.search)) return null;
  for (const [source, pattern] of SOCIAL_HOSTS)
    if (pattern.test(host)) return url.pathname.length > 1 ? { kind: 'social', source } : null;
  for (const [source, pattern] of DIRECTORY_HOSTS)
    if (pattern.test(host)) return { kind: 'directory', source };
  return null;
}

export function canonicalListingUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_|fbclid|gclid|igshid|ref$|si$)/i.test(key)) url.searchParams.delete(key);
  return url.toString().replace(/\/$/, '');
}

export interface ListingEvidence {
  source: string;
  url: string;
  fetchedAt: string;
  ok: boolean;
  note?: string;
  title?: string | null;
  description?: string | null;
  structured?: Record<string, unknown>[];
  text?: string;
}

/** Fetch one directory listing page (not social: those require login and return shells). */
export async function fetchListing(source: string, url: string): Promise<ListingEvidence> {
  const fetchedAt = new Date().toISOString();
  try {
    const page = await safeFetchText(url, { timeoutMs: 8_000, maxBytes: 1_000_000 });
    if (page.status >= 400) return { source, url, fetchedAt, ok: false, note: `HTTP ${page.status}` };
    const text = visibleText(page.body, 3_000);
    if (text.length < 200 || /captcha|are you a robot|access denied/i.test(text.slice(0, 500)))
      return { source, url, fetchedAt, ok: false, note: 'Blocked or empty page' };
    return {
      source,
      url: page.finalUrl,
      fetchedAt: page.fetchedAt,
      ok: true,
      title: pageTitle(page.body),
      description: metaContent(page.body, 'description') ?? metaContent(page.body, 'og:description'),
      structured: jsonLd(page.body)
        .filter((item) =>
          /Business|Organization|Dentist|Physician|Clinic|Place|Store/i.test(String(item['@type'])),
        )
        .slice(0, 3),
      text,
    };
  } catch (error) {
    return { source, url, fetchedAt, ok: false, note: fetchErrorReason(error) };
  }
}
