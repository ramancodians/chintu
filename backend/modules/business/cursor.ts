/** Opaque page cursors: base64url(JSON). Callers must treat them as opaque strings. */
import { BusinessError } from './errors';

export function encodeCursor(value: Record<string, string>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor<K extends string>(
  cursor: string | undefined,
  keys: readonly K[],
): Record<K, string> | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && keys.every((key) => typeof parsed[key] === 'string'))
      return parsed as Record<K, string>;
  } catch {
    // fall through
  }
  throw new BusinessError('INVALID_ARGUMENT', 'Invalid cursor. Pass next_cursor exactly as returned.');
}

/** Cursor for (startsAt, id) keyset pages. */
export function decodeBookingCursor(cursor: string | undefined) {
  const value = decodeCursor(cursor, ['s', 'i'] as const);
  if (!value) return undefined;
  const startsAt = new Date(value.s);
  if (Number.isNaN(startsAt.getTime())) throw new BusinessError('INVALID_ARGUMENT', 'Invalid cursor.');
  return { startsAt, id: value.i };
}

export const bookingCursor = (row: { startsAt: Date; id: string }) =>
  encodeCursor({ s: row.startsAt.toISOString(), i: row.id });
export const idCursor = (row: { id: string }) => encodeCursor({ i: row.id });
export const decodeIdCursor = (cursor: string | undefined) => decodeCursor(cursor, ['i'] as const)?.i;
