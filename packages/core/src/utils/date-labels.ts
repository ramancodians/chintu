/**
 * Day grouping for the record's dated lists — Notes and History both render
 * entries under a day heading, and both need to agree on where a day starts.
 *
 * Use the same IST day boundary in browsers and mobile clients.
 */
import { formatIndiaDateTime, indiaDateKey } from '../../../../shared/india-time';

/** Today as YYYY-MM-DD, locally. */
export function todayLocal(): string {
  return indiaDateKey(new Date());
}

/** The local calendar day of a timestamp, the key entries are grouped under. */
export function dateKey(value: string): string {
  return indiaDateKey(new Date(value));
}

/** The heading for a day key: "Today", or the full date. */
export function dayLabel(key: string): string {
  if (key === todayLocal()) return 'Today';
  return formatIndiaDateTime(`${key}T00:00:00+05:30`, { dateStyle: 'full' });
}

export function timeLabel(value: string): string {
  return formatIndiaDateTime(value, { timeStyle: 'short' });
}
