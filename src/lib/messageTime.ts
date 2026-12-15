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

// Building an Intl formatter is far more expensive than using one, and a transcript
// formats hundreds of times with the same handful of shapes.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(format: MessageTimeFormat, shape: string, options: Intl.DateTimeFormatOptions) {
  const key = `${format.locale ?? ''}|${format.hour12 ?? ''}|${format.timeZone ?? ''}|${shape}`;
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

/** Calendar day of a moment in the format's time zone, as a day count since the epoch. */
function dayNumber(ms: number, format: MessageTimeFormat): number {
  const parts = formatter(format, 'ymd', { year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(ms);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Math.round(Date.UTC(read('year'), read('month') - 1, read('day')) / 86_400_000);
}

function yearOf(ms: number, format: MessageTimeFormat): number {
  const parts = formatter(format, 'ymd', { year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(ms);
  return Number(parts.find((part) => part.type === 'year')?.value);
}

const TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

/**
 * The short label of a message time, as seen at `nowMs`. Calendar days are compared, not
 * elapsed hours, so 11:50 PM is `Yesterday` ten minutes later.
 */
export function formatMessageTime(atMs: number, nowMs: number, format: MessageTimeFormat = {}): string {
  const daysAgo = dayNumber(nowMs, format) - dayNumber(atMs, format);
  const time = formatter(format, 'time', TIME).format(atMs);
  if (daysAgo === 0) return time;
  if (daysAgo === 1) return `${yesterdayWord(format)} ${time}`;
  if (daysAgo > 1 && daysAgo < 7) {
    return `${formatter(format, 'weekday', { weekday: 'short' }).format(atMs)} ${time}`;
  }
  // Older than a week, or ahead of this computer's clock by a day or more.
  return yearOf(atMs, format) === yearOf(nowMs, format)
    ? formatter(format, 'date', { month: 'short', day: 'numeric', ...TIME }).format(atMs)
    : formatter(format, 'date-year', { year: 'numeric', month: 'short', day: 'numeric', ...TIME }).format(atMs);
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
