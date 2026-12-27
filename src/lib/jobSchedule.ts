import type { JobRecord } from './types';

/**
 * A job's schedule in plain words, and the day and time picker of the job form.
 *
 * The gateway stores a schedule as a cron expression, an interval in minutes or one moment.
 * Only a schedule whose meaning is certain is put into words; every other one is shown as
 * written, so a sentence here is never an approximation.
 */

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_CODES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 0].map((day) => ({ day, name: DAY_NAMES[day] }));

/** The steps that divide a day evenly: with any other one, the last gap of the day is shorter. */
export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];

type CronTimes =
  /** At one time on some days of the week (0 is Sunday), in week order. */
  | { kind: 'daily'; hour: number; minute: number; days: number[] }
  /** Every `hours` hours from midnight, at `minute` past. */
  | { kind: 'hours'; hours: number; minute: number }
  | { kind: 'minutes'; minutes: number };

function whole(text: string, max: number): number | null {
  if (!/^\d{1,2}$/.test(text)) return null;
  const value = Number(text);
  return value <= max ? value : null;
}

function step(text: string): number | null {
  const match = /^\*\/(\d{1,2})$/.exec(text);
  return match ? Number(match[1]) : null;
}

function dayOf(text: string): number | null {
  const named = DAY_CODES.indexOf(text.toLowerCase());
  if (named !== -1) return named;
  return /^[0-7]$/.test(text) ? Number(text) : null;
}

function parseDays(field: string): number[] | null {
  if (field === '*') return [0, 1, 2, 3, 4, 5, 6];
  const days = new Set<number>();
  for (const part of field.split(',')) {
    const ends = part.split('-').map(dayOf);
    if (ends.length > 2 || ends.some((day) => day === null)) return null;
    const from = ends[0]!;
    // Sunday is 0 or 7; as the end of a range it is 7 (`6-0`, `mon-sun`).
    const to = ends.length === 1 ? from : ends[1] === 0 ? 7 : ends[1]!;
    if (to < from) return null;
    // From a day to itself: one day to most cron programs, the whole week to Hermes.
    if (ends.length === 2 && part !== '0-7' && from % 7 === to % 7) return null;
    for (let day = from; day <= to; day += 1) days.add(day % 7);
  }
  return [...days].sort((a, b) => a - b);
}

export function parseCron(expr: string): CronTimes | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minuteField, hourField, dayOfMonth, month, dayOfWeek] = fields;
  if (dayOfMonth !== '*' || month !== '*') return null;
  const days = parseDays(dayOfWeek);
  if (!days) return null;
  const minute = whole(minuteField, 59);
  const hour = whole(hourField, 23);
  if (minute !== null && hour !== null) return { kind: 'daily', hour, minute, days };
  if (days.length !== 7) return null;
  if (minute !== null) {
    const hours = hourField === '*' ? 1 : step(hourField);
    return hours !== null && HOUR_STEPS.includes(hours) ? { kind: 'hours', hours, minute } : null;
  }
  if (hourField !== '*') return null;
  const minutes = minuteField === '*' ? 1 : step(minuteField);
  return minutes && 60 % minutes === 0 ? { kind: 'minutes', minutes } : null;
}

/** `every 2h`, `30m`, `every 10 minutes`: an interval as Hermes reads it, in minutes. */
function parseInterval(text: string): number | null {
  const match = /^(?:every\s+)?(\d+)\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i.exec(text.trim());
  if (!match) return null;
  const unit = match[2][0].toLowerCase();
  return Number(match[1]) * (unit === 'd' ? 1440 : unit === 'h' ? 60 : 1) || null;
}

// Building an Intl.DateTimeFormat is far more expensive than using one, and schedule views
// format every row with the same handful of shapes. The cache is bounded so arbitrary typed
// time zones cannot grow memory without limit.
export const MAX_JOB_DATE_FORMATTERS = 64;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

/** @internal */
export function _resetJobDateFormattersForTest(): void {
  dateFormatters.clear();
}

/** @internal */
export function _jobDateFormatterCacheSizeForTest(): number {
  return dateFormatters.size;
}

/**
 * Reuse an `Intl.DateTimeFormat` for a fixed shape (`locale`, `timeZone`, `options`).
 * Invalid time zones throw `RangeError` before anything is cached.
 */
export function cachedJobDateTimeFormat(
  locale: string | undefined,
  timeZone: string | undefined,
  shape: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale ?? ''}\0${timeZone ?? ''}\0${shape}`;
  const existing = dateFormatters.get(key);
  if (existing) return existing;
  const created = new Intl.DateTimeFormat(
    locale,
    timeZone === undefined ? options : { ...options, timeZone },
  );
  if (dateFormatters.size >= MAX_JOB_DATE_FORMATTERS) {
    const oldest = dateFormatters.keys().next().value;
    if (oldest !== undefined) dateFormatters.delete(oldest);
  }
  dateFormatters.set(key, created);
  return created;
}

const CLOCK_OPTIONS: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
const ISO_SHORT_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
};
const NEXT_RUN_PARTS_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  hourCycle: 'h23',
};
const NEXT_RUN_DAY_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: 'long',
  month: 'short',
  day: 'numeric',
};

export function formatClock(hour: number, minute: number): string {
  return cachedJobDateTimeFormat(undefined, undefined, 'clock', CLOCK_OPTIONS).format(
    new Date(2000, 0, 1, hour, minute),
  );
}

/** Short local date and time for a job's next/last run; `—` when absent, raw string if unparseable. */
export function formatIsoShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return cachedJobDateTimeFormat(undefined, undefined, 'iso-short', ISO_SHORT_OPTIONS).format(d);
}

function every(count: number, unit: string): string {
  return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
}

function intervalWords(minutes: number): string {
  return minutes % 60 === 0 ? every(minutes / 60, 'hour') : every(minutes, 'minute');
}

function dayWords(days: number[]): string {
  const key = days.join();
  if (days.length === 7) return 'Every day';
  if (key === '1,2,3,4,5') return 'Weekdays';
  if (key === '0,6') return 'Weekends';
  const names = WEEKDAY_OPTIONS.filter(({ day }) => days.includes(day)).map(({ name }) => `${name}s`);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function cronWords(expr: string): string | null {
  const times = parseCron(expr);
  if (!times) return null;
  if (times.kind === 'minutes') return every(times.minutes, 'minute');
  if (times.kind === 'hours') {
    const words = every(times.hours, 'hour');
    return times.minute === 0 ? words : `${words}, at ${times.minute} past`;
  }
  return `${dayWords(times.days)} at ${formatClock(times.hour, times.minute)}`;
}

/** What a typed schedule means, or null when Iris cannot say for certain. */
export function scheduleWords(text: string): string | null {
  const minutes = parseInterval(text);
  return minutes === null ? cronWords(text) : intervalWords(minutes);
}

type ScheduleFields = Pick<JobRecord, 'schedule' | 'scheduleDisplay'>;

function scheduleField(job: ScheduleFields, key: string): unknown {
  return job.schedule && typeof job.schedule === 'object'
    ? (job.schedule as Record<string, unknown>)[key]
    : undefined;
}

/** The job runs at one moment instead of repeating. */
export function isOneTimeJob(job: ScheduleFields): boolean {
  return scheduleField(job, 'kind') === 'once';
}

/** The schedule in a form the gateway reads back: its cron code, interval or moment. */
export function scheduleSource(job: ScheduleFields): string {
  const expr = scheduleField(job, 'expr');
  if (typeof expr === 'string' && expr.trim()) return expr;
  const runAt = scheduleField(job, 'run_at');
  if (isOneTimeJob(job) && typeof runAt === 'string' && runAt.trim()) return runAt;
  return job.scheduleDisplay ?? '';
}

/** The schedule as written, for a tooltip and for a schedule without words. */
export function scheduleAsWritten(job: ScheduleFields): string {
  return job.scheduleDisplay || scheduleSource(job);
}

export function describeJobSchedule(job: ScheduleFields): { text: string; plain: boolean } {
  if (isOneTimeJob(job)) return { text: 'Once', plain: true };
  const minutes = scheduleField(job, 'minutes');
  const words =
    typeof minutes === 'number' && Number.isInteger(minutes) && minutes > 0
      ? intervalWords(minutes)
      : scheduleWords(scheduleSource(job));
  return words ? { text: words, plain: true } : { text: scheduleAsWritten(job) || '—', plain: false };
}

// --- The picker ------------------------------------------------------------------------------

export type WhenMode = 'daily' | 'weekdays' | 'weekly' | 'hours' | 'custom';

export const WHEN_MODES: { mode: WhenMode; label: string }[] = [
  { mode: 'daily', label: 'Every day' },
  { mode: 'weekdays', label: 'Weekdays' },
  { mode: 'weekly', label: 'Weekly' },
  { mode: 'hours', label: 'Every few hours' },
  { mode: 'custom', label: 'Custom' },
];

export interface WhenPick {
  mode: WhenMode;
  /** `HH:MM`, as a time field holds it; empty while the field is. */
  time: string;
  /** 0 is Sunday. */
  day: number;
  hours: number;
  /** What Custom sends as it is. */
  custom: string;
}

export const DEFAULT_PICK: WhenPick = { mode: 'daily', time: '09:00', day: 1, hours: 4, custom: '' };

/** The picker's setting for a schedule; Custom for one that has no setting of its own. */
export function pickFromSchedule(source: string): WhenPick {
  const pick: WhenPick = { ...DEFAULT_PICK, custom: source };
  const interval = parseInterval(source);
  if (interval !== null) {
    return HOUR_STEPS.includes(interval / 60)
      ? { ...pick, mode: 'hours', hours: interval / 60 }
      : { ...pick, mode: 'custom' };
  }
  const times = parseCron(source);
  if (times?.kind === 'hours' && times.minute === 0) return { ...pick, mode: 'hours', hours: times.hours };
  if (times?.kind === 'daily') {
    const two = (value: number) => String(value).padStart(2, '0');
    const time = `${two(times.hour)}:${two(times.minute)}`;
    if (times.days.length === 7) return { ...pick, mode: 'daily', time };
    if (times.days.join() === '1,2,3,4,5') return { ...pick, mode: 'weekdays', time };
    if (times.days.length === 1) return { ...pick, mode: 'weekly', time, day: times.days[0] };
  }
  return { ...pick, mode: 'custom' };
}

function clockOf(time: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})/.exec(time);
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

/** The schedule to send for a picker setting, or null while it is incomplete. */
export function scheduleFromPick(pick: WhenPick): string | null {
  if (pick.mode === 'custom') return pick.custom.trim() || null;
  if (pick.mode === 'hours') return pick.hours === 1 ? '0 * * * *' : `0 */${pick.hours} * * *`;
  const clock = clockOf(pick.time);
  if (!clock) return null;
  const days = pick.mode === 'daily' ? '*' : pick.mode === 'weekdays' ? '1-5' : String(pick.day);
  return `${clock.minute} ${clock.hour} * * ${days}`;
}

/**
 * The next run of a picker setting, as the clock of `timeZone` (this computer's when empty)
 * reads: a day, or a time for a setting in hours. Null for Custom and an unknown time zone.
 */
export function nextRunOfPick(pick: WhenPick, now: Date, timeZone: string): string | null {
  const schedule = pick.mode === 'custom' ? null : scheduleFromPick(pick);
  const times = schedule ? parseCron(schedule) : null;
  if (!times || times.kind === 'minutes') return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = cachedJobDateTimeFormat(
      'en-US',
      timeZone.trim() || undefined,
      'next-parts',
      NEXT_RUN_PARTS_OPTIONS,
    ).formatToParts(now);
  } catch {
    return null;
  }
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const nowMinutes = part('hour') * 60 + part('minute');
  if (times.kind === 'hours') {
    return formatClock((Math.floor(part('hour') / times.hours) + 1) * times.hours % 24, 0);
  }
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    if (ahead === 0 && times.hour * 60 + times.minute <= nowMinutes) continue;
    const date = new Date(Date.UTC(part('year'), part('month') - 1, part('day') + ahead));
    if (!times.days.includes(date.getUTCDay())) continue;
    return cachedJobDateTimeFormat(undefined, 'UTC', 'next-day', NEXT_RUN_DAY_OPTIONS).format(date);
  }
  return null;
}
