/**
 * Phone number normalisation.
 *
 * Two fields, two different meanings — they are easy to confuse and the
 * confusion has already caused one production outage:
 *
 *   `phone`    the subscriber number in E.164 (`+` then 7–15 digits). This is
 *              what you dial, and it already contains the country code.
 *   `phoneExt` a DESK EXTENSION ("ext 123"), dialled *after* the call connects.
 *              It is NOT a country code and must never be prepended to `phone`.
 *
 * `User` and `Business` have always stored it that way, because signup runs the
 * input through a parser. `Patient` did not: `routes/patients.ts` accepted
 * `phone` as a bare `z.string()` and wrote whatever the form sent. The patient
 * form's only phone input is free text with a `+91 98765 43210` placeholder, so
 * in practice every patient was stored as a bare national number — which no
 * telephony provider will accept. This module is the one place that decides
 * what a stored phone number looks like.
 */

/**
 * Default country code for a bare national number.
 *
 * D10 is an India-only product today, and every existing patient record is an
 * Indian mobile. Kept as a named constant rather than an env var so it is
 * greppable and testable; when the product ships outside India this should
 * become a per-business setting, resolved from the business's own phone number.
 */
export const DEFAULT_COUNTRY_CODE = '+91';

/** `+` followed by 7–15 digits, first digit non-zero. The E.164 shape. */
export const E164 = /^\+[1-9]\d{6,14}$/;

export interface ParsedPhone {
  /** Dialable E.164 number, e.g. "+919876543210". */
  e164: string;
  /** Desk extension digits, if the input carried one. */
  ext?: string;
}

/**
 * Split a trailing desk extension off a phone string.
 * Recognises `ext 123`, `extension 123`, `x123`, `, 456` and `;ext=789`.
 */
function splitExtension(raw: string): { number: string; ext?: string } {
  const match = raw.match(/[\s,;]+(?:ext(?:ension)?|x)[.\s#:=]*(\d+)\s*$/i);
  if (match) {
    return { number: raw.slice(0, raw.length - match[0].length).trim(), ext: match[1] };
  }
  return { number: raw.trim() };
}

/** Remove the formatting humans type: spaces, dashes, dots, parens, nbsp. */
function stripFormatting(value: string): string {
  return value.replace(/[\s\-().\u00A0]/g, '');
}

/**
 * Normalise a human-entered phone number to E.164.
 *
 * Accepts what people actually type — `9632725300`, `+91 96327 25300`,
 * `096327-25300`, `0091 9632725300` — and returns one canonical form, or
 * `null` if it cannot be read as a phone number at all.
 *
 * @param raw            the input string
 * @param defaultCountryCode country code to assume for a bare national number.
 *   Pass `null` to REQUIRE an explicit country code (signup does this, so a
 *   typo cannot silently become an Indian number).
 */
export function normalizePhone(
  raw: string | null | undefined,
  defaultCountryCode: string | null = DEFAULT_COUNTRY_CODE,
): ParsedPhone | null {
  if (typeof raw !== 'string') return null;
  const { number, ext } = splitExtension(raw);
  if (!number) return null;

  let candidate = stripFormatting(number);
  if (!candidate) return null;

  // "00" is the international prefix in most of the world; treat it as "+".
  if (candidate.startsWith('00')) candidate = `+${candidate.slice(2)}`;

  if (!candidate.startsWith('+')) {
    if (!defaultCountryCode) return null;
    // A national number is often written with a trunk prefix ("0 96327 25300").
    // That zero is meaningful only inside the country and must not survive into
    // E.164, where it would produce an unroutable +910963... number.
    const national = candidate.replace(/^0+/, '');
    if (!national) return null;
    candidate = `${defaultCountryCode}${national}`;
  }

  if (!E164.test(candidate)) return null;
  return ext ? { e164: candidate, ext } : { e164: candidate };
}

/** True when a stored value is already a dialable E.164 number. */
export function isE164(value: string | null | undefined): boolean {
  return typeof value === 'string' && E164.test(value);
}

/** Plivo sends international caller IDs with or without the leading plus. */
export function normalizePlivoCallerNumber(raw: string): string | null {
  const value = raw.trim();
  const parsed = normalizePhone(value.startsWith('+') || value.startsWith('00') ? value : `+${value}`, null);
  return parsed && !parsed.ext ? parsed.e164 : null;
}
