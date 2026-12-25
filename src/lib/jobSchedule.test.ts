import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PICK,
  describeJobSchedule,
  formatClock,
  nextRunOfPick,
  pickFromSchedule,
  scheduleFromPick,
  scheduleSource,
  scheduleWords,
  type WhenPick,
} from './jobSchedule';

const cron = (expr: string) => ({ schedule: { kind: 'cron', expr }, scheduleDisplay: expr });
const words = (expr: string) => describeJobSchedule(cron(expr)).text;
const at = formatClock;

describe('a schedule in words', () => {
  it.each([
    ['0 9 * * 1-5', `Weekdays at ${at(9, 0)}`],
    ['0 9 * * MON-FRI', `Weekdays at ${at(9, 0)}`],
    ['30 6 * * *', `Every day at ${at(6, 30)}`],
    ['30 6 * * 0-6', `Every day at ${at(6, 30)}`],
    ['0 7 * * 1', `Mondays at ${at(7, 0)}`],
    ['15 0 * * 0', `Sundays at ${at(0, 15)}`],
    ['15 0 * * 7', `Sundays at ${at(0, 15)}`],
    ['0 8 * * 6,0', `Weekends at ${at(8, 0)}`],
    ['0 8 * * 1,3,0', `Mondays, Wednesdays and Sundays at ${at(8, 0)}`],
    ['0 8 * * 5-7', `Fridays, Saturdays and Sundays at ${at(8, 0)}`],
    ['0 8 * * sat-sun', `Weekends at ${at(8, 0)}`],
    ['0 8 * * mon-sun', `Every day at ${at(8, 0)}`],
    ['0 8 * * 0-7', `Every day at ${at(8, 0)}`],
    ['0 * * * *', 'Every hour'],
    ['0 */4 * * *', 'Every 4 hours'],
    ['15 */4 * * *', 'Every 4 hours, at 15 past'],
    ['*/10 * * * *', 'Every 10 minutes'],
  ])('%s', (expr, text) => {
    expect(describeJobSchedule(cron(expr))).toEqual({ text, plain: true });
  });

  it.each([
    '0 9 1 * *', // a day of the month
    '0 9 * 6 *', // a month
    '0 9,17 * * *', // several times
    '0 */5 * * *', // the last gap of the day is shorter
    '*/7 * * * *',
    '0 */4 * * 1-5',
    '0 9 * * 1#2',
    '0 9 * * 5-1',
    // From a day to itself: one day to most cron programs, the whole week to Hermes.
    '0 9 * * 0-0',
    '0 9 * * sun-sun',
    '0 9 * * 7-7',
    '0 9 * * 7-0',
    '0 9 * * 3-3',
    '0 9 * * 1,6-6',
    '0 99 * * *',
    '0 0 9 * * *', // six fields
  ])('shows %s as written', (expr) => {
    expect(describeJobSchedule(cron(expr))).toEqual({ text: expr, plain: false });
  });

  it('reads intervals, one-time jobs and records without a parsed schedule', () => {
    const of = (schedule: unknown, scheduleDisplay: string | null = null) =>
      describeJobSchedule({ schedule, scheduleDisplay }).text;
    expect(of({ kind: 'interval', minutes: 120 }, 'every 120m')).toBe('Every 2 hours');
    expect(of({ kind: 'interval', minutes: 60 })).toBe('Every hour');
    expect(of({ kind: 'interval', minutes: 90 })).toBe('Every 90 minutes');
    expect(of({ kind: 'once', run_at: '2030-01-01T09:00:00+00:00' }, 'once at 2030-01-01 09:00')).toBe('Once');
    expect(of(null, '0 9 * * 1-5')).toBe(`Weekdays at ${at(9, 0)}`);
    expect(of(null, 'first monday of the month')).toBe('first monday of the month');
    expect(of(null)).toBe('—');
    expect(words('0 9 * * *')).toBe(scheduleWords('0 9 * * *'));
  });

  it('sends back a form the gateway can read', () => {
    expect(scheduleSource({ schedule: { kind: 'cron', expr: '0 9 * * *' }, scheduleDisplay: 'every day at 9am' })).toBe('0 9 * * *');
    // The gateway refuses its own "once at …" wording.
    expect(scheduleSource({ schedule: { kind: 'once', run_at: '2030-01-01T09:00:00+00:00' }, scheduleDisplay: 'once at 2030-01-01 09:00' })).toBe('2030-01-01T09:00:00+00:00');
    expect(scheduleSource({ schedule: { kind: 'interval', minutes: 10 }, scheduleDisplay: 'every 10m' })).toBe('every 10m');
  });
});

describe('the picker', () => {
  it.each([
    ['0 9 * * *', 'daily'],
    ['5 17 * * 1-5', 'weekdays'],
    ['0 7 * * 0', 'weekly'],
    ['0 */4 * * *', 'hours'],
    ['0 * * * *', 'hours'],
  ])('opens %s on its own setting and gives the same code back', (expr, mode) => {
    const pick = pickFromSchedule(expr);
    expect(pick.mode).toBe(mode);
    expect(scheduleFromPick(pick)).toBe(expr);
  });

  it.each(['0 7 * * 1,3', '15 */4 * * *', '0 9 1 * *', 'every 10m', '2030-01-01T09:00:00+00:00'])(
    'opens %s on Custom, unchanged',
    (source) => {
      const pick = pickFromSchedule(source);
      expect(pick.mode).toBe('custom');
      expect(scheduleFromPick(pick)).toBe(source);
    },
  );

  it('opens an interval in hours on Every few hours', () => {
    expect(pickFromSchedule('every 120m')).toMatchObject({ mode: 'hours', hours: 2 });
  });

  it('has no schedule while the time or the code is empty', () => {
    expect(scheduleFromPick({ ...DEFAULT_PICK, time: '' })).toBeNull();
    expect(scheduleFromPick({ ...DEFAULT_PICK, mode: 'custom', custom: '  ' })).toBeNull();
  });

  it('names the next run by the clock of the time zone', () => {
    // Thursday, 23:30 in UTC; Friday, 08:30 in Tokyo.
    const now = new Date('2026-12-24T23:30:00Z');
    const next = (pick: Partial<WhenPick>, zone: string) => nextRunOfPick({ ...DEFAULT_PICK, ...pick }, now, zone);
    const day = (iso: string) =>
      new Date(iso).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
    expect(next({}, 'UTC')).toBe(day('2026-12-25'));
    expect(next({}, 'Asia/Tokyo')).toBe(day('2026-12-25'));
    expect(next({ time: '08:00' }, 'Asia/Tokyo')).toBe(day('2026-12-26'));
    expect(next({ mode: 'weekdays', time: '08:00' }, 'Asia/Tokyo')).toBe(day('2026-12-28'));
    // Today's time has passed: the same day next week.
    expect(next({ mode: 'weekly', day: 4 }, 'UTC')).toBe(day('2026-12-31'));
    expect(next({ mode: 'hours', hours: 4 }, 'UTC')).toBe(at(0, 0));
    expect(next({ mode: 'hours', hours: 4 }, 'Asia/Tokyo')).toBe(at(12, 0));
    expect(next({}, 'Nowhere/Land')).toBeNull();
    expect(next({ mode: 'custom', custom: '0 9 * * *' }, 'UTC')).toBeNull();
  });
});
