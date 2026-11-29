export const INDIA_TIME_ZONE = 'Asia/Kolkata';
export const INDIA_LOCALE = 'en-IN';

type DateStyle = 'full' | 'long' | 'medium' | 'short';

interface IndiaDateTimeOptions {
  locale?: string;
  timeZone?: string;
  dateStyle?: DateStyle;
  timeStyle?: DateStyle;
  showZone?: boolean;
}

/** Render an actual instant with Chintu's display defaults. */
export function formatIndiaDateTime(
  value: Date | string | number,
  options: IndiaDateTimeOptions = {},
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const {
    locale = INDIA_LOCALE,
    timeZone = INDIA_TIME_ZONE,
    dateStyle,
    timeStyle,
    showZone = true,
  } = options;
  const usesDefaults = !dateStyle && !timeStyle;
  const displayTime = usesDefaults ? 'short' : timeStyle;
  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone,
    calendar: 'gregory',
    dateStyle: usesDefaults ? 'medium' : dateStyle,
    timeStyle: displayTime,
    hourCycle: 'h12',
  });
  const parts = formatter.formatToParts(date);
  const zoneName = parts.find((part) => part.type === 'timeZoneName')?.value;
  const formatted = parts
    .filter((part) => part.type !== 'timeZoneName')
    .map((part) => part.type === 'dayPeriod' && /^(am|pm)$/i.test(part.value)
      ? part.value.toUpperCase()
      : part.value)
    .join('')
    .trim();
  if (!displayTime || !showZone) return formatted;
  const zone = timeZone === INDIA_TIME_ZONE || timeZone === 'Asia/Calcutta' ? 'IST' : (zoneName ?? timeZone);
  return formatted + ' ' + zone;
}

const indiaCalendar = new Intl.DateTimeFormat(INDIA_LOCALE, {
  timeZone: INDIA_TIME_ZONE,
  calendar: 'gregory',
  numberingSystem: 'latn',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar date in India, used as a stable YYYY-MM-DD grouping key. */
export function indiaDateKey(date: Date): string {
  const parts = indiaCalendar.formatToParts(date);
  const part = (name: string) => parts.find((item) => item.type === name)?.value;
  return [part('year'), part('month'), part('day')].join('-');
}

/** Format an already-local time of day, such as a configured opening hour. */
export function formatWallClockMinute(minute: number): string {
  return formatIndiaDateTime(Date.UTC(2000, 0, 1, 0, minute), {
    timeZone: 'UTC',
    timeStyle: 'short',
    showZone: false,
  });
}
