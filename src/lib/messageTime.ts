/**
 * Message timestamps of the chat transcript.
 *
 * A label is short and relative to the current day: the time alone for today, `Yesterday`
 * and the time, the weekday and the time within the last week, the date and the time
 * beyond that, with the year only when it is not the current year. Everything is formatted
 * by the built-in `Intl` API in the locale of the webview, including its 12 or 24 hour
 * clock.
 *
 * A label depends on the message's time and on the current day only, never on the current
 * minute, so the whole chat needs one timer: the one `watchDayChange` sets for the next
 * local midnight.
 *
 * Plain TypeScript, no Svelte dependency (tests in `messageTime.test.ts`).
 */

import { formatCompactTokens } from './statusBar';
import type { RunUsage } from './types';

export const DEFAULT_SHOW_MESSAGE_TIMESTAMPS = true;
export const DEFAULT_SHOW_MESSAGE_USAGE = true;

/** Read a stored value: timestamps are shown unless the setting was turned off. */
export function parseShowMessageTimestamps(value: unknown): boolean {
  return value !== false;
}

/** Read a stored value: message usage pills are shown unless the setting was turned off. */
export function parseShowMessageUsage(value: unknown): boolean {
  return value !== false;
}

/** Total tokens represented by a `RunUsage` payload, or null when no positive count is known. */
export function usageTotalTokens(usage: RunUsage | null | undefined): number | null {
  if (!usage) return null;
  if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens) && usage.total_tokens > 0) {
    return usage.total_tokens;
  }
  const parts = [usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.cache_write_tokens]
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0);
  if (parts.length === 0) return null;
  return parts.reduce((sum, n) => sum + n, 0);
}

/** Compact label for a message footer usage pill (e.g. `Usage 77.4k tok`), or null when unknown. */
export function formatMessageUsageLabel(tokens: number | null | undefined): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  return `Usage ${formatCompactTokens(tokens)} tok`;
}

export interface MessageTimeFormat {
  /** BCP 47 locale; the webview's own when unset. */
  locale?: string;
  /** Force a 12 hour (`true`) or 24 hour (`false`) clock; the locale's own when unset. */
  hour12?: boolean;
  /** IANA time zone; the system's own when unset. */
  timeZone?: string;
}

/**
 * A stored or measured time as milliseconds since the epoch, or null when there is none.
 * Zero, negative and non-finite values are "no time": a message without a known time
 * shows no timestamp.
 */
export function validTimeMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

const YMD: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' };
const TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
const WEEKDAY: Intl.DateTimeFormatOptions = { weekday: 'short' };
const DATE_TIME: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', ...TIME };
const DATE_YEAR_TIME: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric', ...TIME };

const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;
// Every IANA time zone offset since May 1972 is a whole number of minutes, so timestamps
// from 1973 onward map cleanly to whole UTC minute buckets and local calendar days.
const MIN_MINUTE_BUCKET_MS = 100_000_000_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const LABEL_CACHE_MAX = 2_048;

interface CalendarDay {
  day: number;
  year: number;
}

// Building an Intl formatter is far more expensive than using one, and a transcript
// formats hundreds of times with the same handful of shapes.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatBaseKey(format: MessageTimeFormat): string {
  if (!format.locale && format.hour12 === undefined && !format.timeZone) return '||';
  return `${format.locale ?? ''}|${format.hour12 ?? ''}|${format.timeZone ?? ''}`;
}

function formatter(
  format: MessageTimeFormat,
  shape: string,
  options: Intl.DateTimeFormatOptions,
  baseKey = formatBaseKey(format),
) {
  const key = `${baseKey}|${shape}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(format.locale, {
      ...options,
      ...(format.hour12 === undefined ? {} : { hour12: format.hour12 }),
      ...(format.timeZone ? { timeZone: format.timeZone } : {}),
    });
    formatters.set(key, found);
  }
  return found;
}

const relativeDay = new Map<string, string>();

/** The locale's word for the day before today, capitalised (`Yesterday`). */
function yesterdayWord(format: MessageTimeFormat): string {
  const key = format.locale ?? '';
  let word = relativeDay.get(key);
  if (word === undefined) {
    const raw = new Intl.RelativeTimeFormat(format.locale, { numeric: 'auto' }).format(-1, 'day');
    word = raw.charAt(0).toLocaleUpperCase(format.locale) + raw.slice(1);
    relativeDay.set(key, word);
  }
  return word;
}

let defaultGregorian: boolean | null = null;
const gregorianByLocale = new Map<string, boolean>();

/**
 * Local `Date` getters match `Intl.DateTimeFormat` calendar math when no explicit time
 * zone is set and the locale uses the Gregorian calendar with Latin digits.
 */
function isGregorianLocale(locale: string | undefined): boolean {
  if (locale === undefined) {
    if (defaultGregorian === null) {
      const resolved = new Intl.DateTimeFormat(undefined, YMD).resolvedOptions();
      defaultGregorian = resolved.calendar === 'gregory' && resolved.numberingSystem === 'latn';
    }
    return defaultGregorian;
  }
  let ok = gregorianByLocale.get(locale);
  if (ok === undefined) {
    const resolved = new Intl.DateTimeFormat(locale, YMD).resolvedOptions();
    ok = resolved.calendar === 'gregory' && resolved.numberingSystem === 'latn';
    gregorianByLocale.set(locale, ok);
  }
  return ok;
}

function calendarDayFromParts(ms: number, format: MessageTimeFormat, baseKey: string): CalendarDay {
  const parts = formatter(format, 'ymd', YMD, baseKey).formatToParts(ms);
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
  }
  return {
    day: Math.round(Date.UTC(year, month - 1, day) / MS_PER_DAY),
    year,
  };
}

function putBounded<V>(cache: Map<string, V>, key: string, value: V): V {
  if (cache.size >= LABEL_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

// Bounded minute-bucket calendar day cache for the `formatToParts` path (explicit time zone
// or non-Gregorian calendar), covering both `nowMs` and `atMs` across renders and day rollovers.
const partsDayCache = new Map<string, CalendarDay>();

function calendarDayFromPartsCached(ms: number, format: MessageTimeFormat, baseKey: string): CalendarDay {
  if (ms >= MIN_MINUTE_BUCKET_MS && ms <= MAX_DATE_MS) {
    const minute = Math.floor(ms / MS_PER_MINUTE);
    const key = format.timeZone
      ? `${format.locale ?? ''}|${format.timeZone}|${minute}`
      : `${format.locale ?? ''}||${minute}|${new Date(ms).getTimezoneOffset()}`;
    const cached = partsDayCache.get(key);
    if (cached !== undefined) return cached;
    return putBounded(partsDayCache, key, calendarDayFromParts(ms, format, baseKey));
  }
  return calendarDayFromParts(ms, format, baseKey);
}

const weekdayLabels = new Map<string, string>();

function weekdayWord(format: MessageTimeFormat, baseKey: string, weekday: number, atMs: number): string {
  const key = `${format.locale ?? ''}|${weekday}`;
  let word = weekdayLabels.get(key);
  if (word === undefined) {
    word = formatter(format, 'weekday', WEEKDAY, baseKey).format(atMs);
    weekdayLabels.set(key, word);
  }
  return word;
}

// Bounded caches for formatted pieces:
// - `timeLabels` caches time-of-day strings (at most 1,440 wall-clock minutes per locale/clock).
// - `labelCache` caches minute-bucket date/time strings keyed by shape (`t`, `d`, `y`) so
//   day rollovers reuse already-formatted labels instead of invalidating the entire transcript.
const timeLabels = new Map<string, string>();
const labelCache = new Map<string, string>();

function cachedTimeLabel(
  atMs: number,
  format: MessageTimeFormat,
  baseKey: string,
  useLocal: boolean,
  canBucket: boolean,
  atMinute: number,
  atOffset: number,
): string {
  if (!canBucket) return formatter(format, 'time', TIME, baseKey).format(atMs);
  if (useLocal) {
    const minuteOfDay = (((atMinute - atOffset) % 1440) + 1440) % 1440;
    const key = `${format.locale ?? ''}|${format.hour12 ?? ''}|${minuteOfDay}`;
    const hit = timeLabels.get(key);
    if (hit !== undefined) return hit;
    return putBounded(timeLabels, key, formatter(format, 'time', TIME, baseKey).format(atMs));
  }
  const key = format.timeZone
    ? `${baseKey}|t|${atMinute}`
    : `${baseKey}|t|${atMinute}|${atOffset}`;
  const hit = labelCache.get(key);
  if (hit !== undefined) return hit;
  return putBounded(labelCache, key, formatter(format, 'time', TIME, baseKey).format(atMs));
}

function cachedDateLabel(
  atMs: number,
  format: MessageTimeFormat,
  baseKey: string,
  sameYear: boolean,
  canBucket: boolean,
  atMinute: number,
  atOffset: number,
): string {
  const shape = sameYear ? 'date' : 'date-year';
  const options = sameYear ? DATE_TIME : DATE_YEAR_TIME;
  if (!canBucket) return formatter(format, shape, options, baseKey).format(atMs);
  const key = format.timeZone
    ? `${baseKey}|${sameYear ? 'd' : 'y'}|${atMinute}`
    : `${baseKey}|${sameYear ? 'd' : 'y'}|${atMinute}|${atOffset}`;
  const hit = labelCache.get(key);
  if (hit !== undefined) return hit;
  return putBounded(labelCache, key, formatter(format, shape, options, baseKey).format(atMs));
}

/**
 * The short label of a message time, as seen at `nowMs`. Calendar days are compared, not
 * elapsed hours, so 11:50 PM is `Yesterday` ten minutes later.
 */
export function formatMessageTime(atMs: number, nowMs: number, format: MessageTimeFormat = {}): string {
  const baseKey = formatBaseKey(format);
  const gregorian = isGregorianLocale(format.locale);
  const useLocal = !format.timeZone && gregorian;

  let nowDay: number;
  let nowYear = Number.NaN;
  let nowDate: Date | null = null;
  if (useLocal) {
    nowDate = new Date(nowMs);
    if (nowMs >= MIN_MINUTE_BUCKET_MS && nowMs <= MAX_DATE_MS) {
      nowDay = Math.floor((nowMs - nowDate.getTimezoneOffset() * MS_PER_MINUTE) / MS_PER_DAY);
    } else {
      nowYear = nowDate.getFullYear();
      if (Number.isNaN(nowYear) || nowYear < 100) {
        const nowDY = calendarDayFromParts(nowMs, format, baseKey);
        nowDay = nowDY.day;
        nowYear = nowDY.year;
      } else {
        nowDay = Math.round(Date.UTC(nowYear, nowDate.getMonth(), nowDate.getDate()) / MS_PER_DAY);
      }
    }
  } else {
    const nowDY = calendarDayFromPartsCached(nowMs, format, baseKey);
    nowDay = nowDY.day;
    nowYear = nowDY.year;
  }

  const canBucket = atMs >= MIN_MINUTE_BUCKET_MS && atMs <= MAX_DATE_MS && Number.isFinite(nowDay);
  const atMinute = canBucket ? Math.floor(atMs / MS_PER_MINUTE) : 0;
  let atDate: Date | null = null;
  let atOffset = 0;
  let atDay: number;
  let atYear = Number.NaN;
  let weekday = -1;
  if (useLocal) {
    atDate = new Date(atMs);
    if (canBucket) {
      atOffset = atDate.getTimezoneOffset();
      atDay = Math.floor((atMs - atOffset * MS_PER_MINUTE) / MS_PER_DAY);
    } else {
      atYear = atDate.getFullYear();
      if (Number.isNaN(atYear) || atYear < 100) {
        const atDY = calendarDayFromParts(atMs, format, baseKey);
        atDay = atDY.day;
        atYear = atDY.year;
      } else {
        atDay = Math.round(Date.UTC(atYear, atDate.getMonth(), atDate.getDate()) / MS_PER_DAY);
      }
    }
  } else {
    if (canBucket && !format.timeZone) atOffset = new Date(atMs).getTimezoneOffset();
    const atDY = calendarDayFromPartsCached(atMs, format, baseKey);
    atDay = atDY.day;
    atYear = atDY.year;
    if (gregorian && Number.isFinite(atDay) && atYear >= 100) {
      weekday = (((atDay + 4) % 7) + 7) % 7;
    }
  }

  const daysAgo = nowDay - atDay;
  if (daysAgo === 0) {
    return cachedTimeLabel(atMs, format, baseKey, useLocal, canBucket, atMinute, atOffset);
  }
  if (daysAgo === 1) {
    return `${yesterdayWord(format)} ${cachedTimeLabel(atMs, format, baseKey, useLocal, canBucket, atMinute, atOffset)}`;
  }
  if (daysAgo > 1 && daysAgo < 7) {
    if (useLocal && atDate !== null && weekday < 0) {
      weekday = atDate.getDay();
    }
    const dayName =
      weekday >= 0
        ? weekdayWord(format, baseKey, weekday, atMs)
        : formatter(format, 'weekday', WEEKDAY, baseKey).format(atMs);
    return `${dayName} ${cachedTimeLabel(atMs, format, baseKey, useLocal, canBucket, atMinute, atOffset)}`;
  }
  // Older than a week, or ahead of this computer's clock by a day or more.
  if (useLocal) {
    if (Number.isNaN(atYear) && atDate !== null) atYear = atDate.getFullYear();
    if (Number.isNaN(nowYear) && nowDate !== null) nowYear = nowDate.getFullYear();
  }
  return cachedDateLabel(atMs, format, baseKey, atYear === nowYear, canBucket, atMinute, atOffset);
}

/** The full date and time with seconds and time zone, shown on hover and focus. */
export function formatFullMessageTime(atMs: number, format: MessageTimeFormat = {}): string {
  return formatter(format, 'full', { dateStyle: 'full', timeStyle: 'long' }).format(atMs);
}

/** Machine-readable value for the `datetime` attribute of a `<time>` element. */
export function messageTimeIso(atMs: number): string {
  return new Date(atMs).toISOString();
}

/** Milliseconds from `nowMs` to the next local midnight (always at least 1). */
export function msUntilNextDay(nowMs: number): number {
  const now = new Date(nowMs);
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  return Math.max(1, next - nowMs);
}

/** A stable value per local calendar day. */
export function localDayKey(nowMs: number): number {
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** A timer can fire a little early; landing just past midnight avoids a second round. */
const DAY_CHANGE_SLACK_MS = 250;

export interface DayWatchOptions {
  now?: () => number;
  /** The document whose return to view is a moment to look at the clock again. */
  doc?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> | null;
}

/**
 * Calls `onDayChange` with the current time whenever the local calendar day has changed.
 * One timeout, set for the next local midnight and set again after it fires: no interval,
 * nothing per message. A computer that slept through midnight fires its timer late, so the
 * day is also compared when the document becomes visible again.
 *
 * Returns the function that stops the watch.
 */
export function watchDayChange(onDayChange: (nowMs: number) => void, options: DayWatchOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const doc = options.doc === undefined ? (typeof document === 'undefined' ? null : document) : options.doc;
  let day = localDayKey(now());
  let timer: ReturnType<typeof setTimeout> | null = null;

  const check = () => {
    const current = now();
    const today = localDayKey(current);
    if (today !== day) {
      day = today;
      onDayChange(current);
    }
  };
  const schedule = () => {
    timer = setTimeout(() => {
      check();
      schedule();
    }, msUntilNextDay(now()) + DAY_CHANGE_SLACK_MS);
  };
  const onVisible = () => {
    if (doc?.visibilityState !== 'visible') return;
    check();
    // The pending timeout was measured before the pause; measure again from now.
    if (timer !== null) clearTimeout(timer);
    schedule();
  };

  schedule();
  doc?.addEventListener('visibilitychange', onVisible);
  return () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    doc?.removeEventListener('visibilitychange', onVisible);
  };
}
