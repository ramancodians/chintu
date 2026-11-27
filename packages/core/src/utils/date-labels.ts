/**
 * Day grouping for the record's dated lists — Notes and History both render
 * entries under a day heading, and both need to agree on where a day starts.
 *
 * Everything here works in the BROWSER's timezone, which is the business's own,
 * so a note written at 11pm files under that evening rather than tomorrow.
 */

/** Today as YYYY-MM-DD, locally. */
export function todayLocal(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** The local calendar day of a timestamp, the key entries are grouped under. */
export function dateKey(value: string): string {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** The heading for a day key: "Today", or the full date. */
export function dayLabel(key: string): string {
  if (key === todayLocal()) return 'Today';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'full' }).format(new Date(`${key}T00:00:00`));
}

export function timeLabel(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}
