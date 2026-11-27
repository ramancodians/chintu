import { describe, expect, test } from 'bun:test';
import { DEFAULT_COUNTRY_CODE, isE164, normalizePhone } from './phone';

describe('normalizePhone', () => {
  test('adds the default country code to a bare national number', () => {
    // The exact shape every existing patient record was stored in, and the
    // reason automated reminder calls failed for 31 of 32 patients.
    expect(normalizePhone('9632725300')).toEqual({ e164: '+919632725300' });
  });

  test('keeps an explicit country code untouched', () => {
    expect(normalizePhone('+14155552671')).toEqual({ e164: '+14155552671' });
  });

  test('strips the formatting people actually type', () => {
    for (const input of ['+91 96327 25300', '+91-96327-25300', '+91 (96327) 25300', ' +919632725300 ']) {
      expect(normalizePhone(input)).toEqual({ e164: '+919632725300' });
    }
  });

  test('drops the national trunk prefix instead of embedding it', () => {
    // "+9109632725300" would be silently unroutable, which is worse than a
    // rejection because it fails only once a real call is placed.
    expect(normalizePhone('09632725300')).toEqual({ e164: '+919632725300' });
    expect(normalizePhone('0 96327 25300')).toEqual({ e164: '+919632725300' });
  });

  test('treats a 00 international prefix as +', () => {
    expect(normalizePhone('00919632725300')).toEqual({ e164: '+919632725300' });
  });

  test('separates a desk extension from the number', () => {
    expect(normalizePhone('+919632725300 ext 42')).toEqual({ e164: '+919632725300', ext: '42' });
    expect(normalizePhone('+919632725300 x42')).toEqual({ e164: '+919632725300', ext: '42' });
    expect(normalizePhone('9632725300 extension 42')).toEqual({ e164: '+919632725300', ext: '42' });
  });

  test('rejects a bare "number, digits" form rather than guessing', () => {
    // Ambiguous: the trailing digits could be an extension or part of the
    // number. Guessing wrong means dialling a truncated number, so this
    // rejects and makes the operator disambiguate. An explicit ext/x marker
    // is the supported way to record an extension.
    expect(normalizePhone('9632725300, 42')).toBeNull();
  });

  test('requires an explicit country code when no default is given', () => {
    // Signup passes null so a mistyped foreign number cannot silently become
    // an Indian one.
    expect(normalizePhone('9632725300', null)).toBeNull();
    expect(normalizePhone('+919632725300', null)).toEqual({ e164: '+919632725300' });
  });

  test('rejects input that is not a phone number', () => {
    for (const input of ['', '   ', 'not a phone', '+', '+0123456789', '12', null, undefined]) {
      expect(normalizePhone(input as string)).toBeNull();
    }
  });

  test('rejects a number that is too long for E.164', () => {
    expect(normalizePhone('+1234567890123456')).toBeNull();
  });

  test('default country code is India', () => {
    expect(DEFAULT_COUNTRY_CODE).toBe('+91');
  });
});

describe('isE164', () => {
  test('accepts only dialable stored values', () => {
    expect(isE164('+919632725300')).toBe(true);
    expect(isE164('9632725300')).toBe(false);
    expect(isE164(null)).toBe(false);
    expect(isE164(undefined)).toBe(false);
  });
});
