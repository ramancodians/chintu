/** Dependency-free HTML helpers: visible text, links, meta tags, JSON-LD, contact patterns. */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

export function visibleText(html: string, maxChars = 8_000): string {
  const text = html
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|li|h[1-6]|tr|section|article|header|footer)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(text)
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, maxChars);
}

export function pageTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return match ? decodeEntities(match[1]!).replace(/\s+/g, ' ').trim() || null : null;
}

export function metaContent(html: string, name: string): string | null {
  const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name.replace(/[:.]/g, '\\$&')}["'][^>]*>`, 'i');
  const tag = re.exec(html)?.[0];
  const content = tag ? /content=["']([^"']*)["']/i.exec(tag)?.[1] : null;
  return content ? decodeEntities(content).trim() || null : null;
}

export interface Link {
  href: string;
  text: string;
}

export function links(html: string, baseUrl: string): Link[] {
  const out: Link[] = [];
  const re = /<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) && out.length < 1_000) {
    const raw = decodeEntities(match[1]!.trim());
    try {
      const href =
        raw.startsWith('mailto:') || raw.startsWith('tel:') ? raw : new URL(raw, baseUrl).toString();
      out.push({ href, text: visibleText(match[2]!, 120) });
    } catch {
      // ignore malformed hrefs
    }
  }
  return out;
}

/** Flattened JSON-LD objects (handles @graph and arrays). */
export function jsonLd(html: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  const visit = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      out.push(obj);
      if (obj['@graph']) visit(obj['@graph']);
    }
  };
  while ((match = re.exec(html)) && out.length < 50) {
    try {
      visit(JSON.parse(match[1]!.trim()));
    } catch {
      // ignore invalid JSON-LD
    }
  }
  return out;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi;
const ASSET_EXT = /\.(png|jpe?g|gif|webp|svg|css|js)$/i;

export function findEmails(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.match(EMAIL_RE) ?? []) {
    const email = m.toLowerCase().replace(/\.$/, '');
    if (ASSET_EXT.test(email) || /example\.|sentry|wixpress|@\d/.test(email)) continue;
    found.add(email);
  }
  return [...found].slice(0, 10);
}

/** Indian and international phone numbers written in text (conservative). */
export function findPhones(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:\+\d{1,3}[\s-]?)?(?:\(?0?\d{2,5}\)?[\s-]?)?\d{3,5}[\s-]?\d{4,6}/g;
  for (const m of text.match(re) ?? []) {
    const digits = m.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 13) continue;
    if (/^(19|20)\d{2}(19|20)\d{2}/.test(digits)) continue; // year ranges
    found.add(m.trim());
  }
  return [...found].slice(0, 10);
}

export function findEstablishedYear(text: string): number | null {
  const match =
    /\b(?:since|established(?:\s+in)?|estd\.?|est\.|founded(?:\s+in)?|serving\s+since)\s*:?\s*((?:19|20)\d{2})\b/i.exec(
      text,
    );
  if (!match) return null;
  const year = Number(match[1]);
  return year >= 1850 && year <= new Date().getFullYear() ? year : null;
}
