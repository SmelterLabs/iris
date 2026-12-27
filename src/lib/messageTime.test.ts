import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatFullMessageTime,
  formatMessageTime,
  formatMessageUsageLabel,
  localDayKey,
  messageTimeIso,
  msUntilNextDay,
  parseShowMessageTimestamps,
  parseShowMessageUsage,
  usageTotalTokens,
  validTimeMs,
  watchDayChange,
  type MessageTimeFormat,
} from './messageTime';

const EN: MessageTimeFormat = { locale: 'en-US', timeZone: 'UTC' };
const EN_24: MessageTimeFormat = { ...EN, hour12: false };
const DE: MessageTimeFormat = { locale: 'de-DE', timeZone: 'UTC' };

const utc = (iso: string) => Date.parse(`${iso}Z`);
/** Some runtimes put a narrow no-break space before AM/PM; compare with plain spaces. */
const plain = (text: string) => text.replace(/[  ]/g, ' ');
const label = (at: string, now: string, format: MessageTimeFormat = EN) =>
  plain(formatMessageTime(utc(at), utc(now), format));

// Wednesday.
const NOW = '2026-06-10T15:30:00';

describe('formatMessageTime', () => {
  it('shows the time alone for a message of today', () => {
    expect(label('2026-06-10T14:45:00', NOW)).toBe('2:45 PM');
    expect(label('2026-06-10T00:00:00', NOW)).toBe('12:00 AM');
    expect(label('2026-06-10T09:05:00', NOW)).toBe('9:05 AM');
  });

  it('names yesterday', () => {
    expect(label('2026-06-09T14:45:00', NOW)).toBe('Yesterday 2:45 PM');
    // By the calendar, not by elapsed hours: one minute to midnight is still yesterday.
    expect(label('2026-06-09T23:59:00', '2026-06-10T00:01:00')).toBe('Yesterday 11:59 PM');
  });

  it('shows the weekday within the last week', () => {
    expect(label('2026-06-08T14:45:00', NOW)).toBe('Mon 2:45 PM');
    expect(label('2026-06-04T08:00:00', NOW)).toBe('Thu 8:00 AM');
  });

  it('shows the date once the weekday would be ambiguous', () => {
    // The same weekday one week earlier.
    expect(label('2026-06-03T14:45:00', NOW)).toBe('Jun 3, 2:45 PM');
    expect(label('2026-01-15T14:45:00', NOW)).toBe('Jan 15, 2:45 PM');
  });

  it('adds the year only when it is not the current year', () => {
    expect(label('2025-12-03T14:45:00', NOW)).toBe('Dec 3, 2025, 2:45 PM');
    // A few days back across New Year is still within the last week.
    expect(label('2025-12-30T14:45:00', '2026-01-02T10:00:00')).toBe('Tue 2:45 PM');
    expect(label('2025-12-20T14:45:00', '2026-01-02T10:00:00')).toBe('Dec 20, 2025, 2:45 PM');
  });

  it('shows the date for a time ahead of this clock by a day or more', () => {
    expect(label('2026-06-11T01:00:00', NOW)).toBe('Jun 11, 1:00 AM');
  });

  it('changes a label when midnight passes', () => {
    const sent = '2026-06-10T23:50:00';
    expect(label(sent, '2026-06-10T23:59:59')).toBe('11:50 PM');
    expect(label(sent, '2026-06-11T00:00:00')).toBe('Yesterday 11:50 PM');
    expect(label(sent, '2026-06-12T00:00:00')).toBe('Wed 11:50 PM');
    expect(label(sent, '2026-06-17T00:00:00')).toBe('Jun 10, 11:50 PM');
  });

  it('uses a 12 or a 24 hour clock', () => {
    expect(label('2026-06-10T14:45:00', NOW, { ...EN, hour12: true })).toBe('2:45 PM');
    expect(label('2026-06-10T14:45:00', NOW, EN_24)).toBe('14:45');
    expect(label('2026-06-09T14:45:00', NOW, EN_24)).toBe('Yesterday 14:45');
    expect(label('2026-06-08T00:05:00', NOW, EN_24)).toBe('Mon 00:05');
    expect(label('2025-12-03T14:45:00', NOW, EN_24)).toBe('Dec 3, 2025, 14:45');
  });

  it('follows the locale: its clock, its words and its date order', () => {
    expect(label('2026-06-10T14:45:00', NOW, DE)).toBe('14:45');
    expect(label('2026-06-09T14:45:00', NOW, DE)).toBe('Gestern 14:45');
    expect(label('2026-06-08T14:45:00', NOW, DE)).toMatch(/^Mo\.? 14:45$/);
    expect(label('2026-01-15T14:45:00', NOW, DE)).toMatch(/^15\. Jan\.?,? 14:45$/);
  });

  it('compares days in the given time zone', () => {
    const tokyo: MessageTimeFormat = { locale: 'en-US', timeZone: 'Asia/Tokyo' };
    // 20:00 UTC on the 9th is 05:00 on the 10th in Tokyo: the same day as `NOW` there.
    expect(plain(formatMessageTime(utc('2026-06-09T20:00:00'), utc('2026-06-10T03:00:00'), tokyo))).toBe('5:00 AM');
    expect(label('2026-06-09T20:00:00', '2026-06-10T03:00:00')).toBe('Yesterday 8:00 PM');
  });

  it('matches reference Intl calendar math across DST, boundaries, pre-1970, and non-Gregorian locales', () => {
    const refFormat = (atMs: number, nowMs: number, format: MessageTimeFormat = {}): string => {
      const make = (options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat(format.locale, {
          ...options,
          ...(format.hour12 === undefined ? {} : { hour12: format.hour12 }),
          ...(format.timeZone ? { timeZone: format.timeZone } : {}),
        });
      const ymd = make({ year: 'numeric', month: 'numeric', day: 'numeric' });
      const readDay = (ms: number) => {
        const parts = ymd.formatToParts(ms);
        const val = (t: string) => Number(parts.find((p) => p.type === t)?.value);
        return { day: Math.round(Date.UTC(val('year'), val('month') - 1, val('day')) / 86_400_000), year: val('year') };
      };
      const nowD = readDay(nowMs);
      const atD = readDay(atMs);
      const daysAgo = nowD.day - atD.day;
      const time = make({ hour: 'numeric', minute: '2-digit' }).format(atMs);
      if (daysAgo === 0) return time;
      if (daysAgo === 1) {
        const raw = new Intl.RelativeTimeFormat(format.locale, { numeric: 'auto' }).format(-1, 'day');
        const word = raw.charAt(0).toLocaleUpperCase(format.locale) + raw.slice(1);
        return `${word} ${time}`;
      }
      if (daysAgo > 1 && daysAgo < 7) {
        return `${make({ weekday: 'short' }).format(atMs)} ${time}`;
      }
      return atD.year === nowD.year
        ? make({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(atMs)
        : make({ year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(atMs);
    };

    const formats: MessageTimeFormat[] = [
      {},
      { locale: 'en-US', hour12: true },
      { locale: 'en-GB', hour12: false },
      { locale: 'de-DE' },
      { locale: 'th-TH' },
      { locale: 'fa-IR' },
      { locale: 'ar-EG' },
      { locale: 'en-US-u-ca-hebrew' },
      { locale: 'en-US', timeZone: 'America/New_York' },
      { locale: 'en-US', timeZone: 'Asia/Kolkata' },
      { locale: 'en-US', timeZone: 'Asia/Kathmandu' },
      { locale: 'en-US', timeZone: 'Australia/Lord_Howe' },
    ];
    const anchors = [
      Date.UTC(2026, 2, 8, 8, 30, 0), // US spring-forward DST day
      Date.UTC(2026, 10, 1, 7, 30, 0), // US fall-back DST day
      Date.UTC(2026, 0, 1, 0, 5, 0), // New Year boundary
      Date.UTC(2024, 1, 29, 23, 59, 0), // Leap day
      Date.UTC(1960, 4, 15, 12, 0, 0), // Negative (pre-1970) epoch ms
      new Date(50, 5, 10, 12, 0, 0).getTime(), // Year < 100
    ];
    const offsets = [
      -86_400_000 * 2,
      0,
      59_999.9,
      60_000,
      86_400_000 - 1_000,
      86_400_000,
      86_400_000 * 3,
      86_400_000 * 7,
      86_400_000 * 400,
    ];
    for (const fmt of formats) {
      for (const nowMs of anchors) {
        for (const off of offsets) {
          const atMs = nowMs - off;
          const expected = refFormat(atMs, nowMs, fmt);
          expect(formatMessageTime(atMs, nowMs, fmt)).toBe(expected);
          // Warm cache call must stay identical.
          expect(formatMessageTime(atMs, nowMs, fmt)).toBe(expected);
        }
      }
    }
  });

  it('throws RangeError for non-finite or out-of-range timestamps just like Intl', () => {
    const valid = utc(NOW);
    expect(() => formatMessageTime(Number.NaN, valid)).toThrow(RangeError);
    expect(() => formatMessageTime(valid, Number.NaN)).toThrow(RangeError);
    expect(() => formatMessageTime(Number.POSITIVE_INFINITY, valid)).toThrow(RangeError);
    expect(() => formatMessageTime(valid, 9e15)).toThrow(RangeError);
  });

  it('avoids formatToParts on the local Gregorian path and reuses bounded minute-bucket labels', () => {
    const countIntl = (fn: () => void) => {
      let formatToPartsCalls = 0;
      let formatCalls = 0;
      const origFTP = Intl.DateTimeFormat.prototype.formatToParts;
      const origFormatDesc = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!;
      Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
        formatToPartsCalls += 1;
        return origFTP.apply(this, args);
      };
      Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
        configurable: true,
        get() {
          const bound = origFormatDesc.get!.call(this) as (date?: number | Date) => string;
          return (date?: number | Date) => {
            formatCalls += 1;
            return bound(date);
          };
        },
      });
      try {
        fn();
      } finally {
        Intl.DateTimeFormat.prototype.formatToParts = origFTP;
        Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', origFormatDesc);
      }
      return { formatToPartsCalls, formatCalls };
    };

    // Fresh future year (2028) so earlier tests cannot pre-populate these buckets.
    const baseNow = Date.UTC(2028, 5, 20, 16, 0, 0);
    const burstOlder = Array.from({ length: 400 }, (_, i) => baseNow - 10 * 86_400_000 - i * 15_000);

    // 1. Local path: 0 formatToParts calls (baseline ran 1,600) and <= 101 .format calls (baseline ran 800).
    const coldLocal = countIntl(() => {
      for (const ts of burstOlder) formatMessageTime(ts, baseNow);
    });
    expect(coldLocal.formatToPartsCalls).toBe(0);
    expect(coldLocal.formatCalls).toBeLessThanOrEqual(101);

    // 2. Day rollover in the same year reuses formatted date labels with 0 ICU calls.
    const nextDayNow = baseNow + 86_400_000;
    const rolloverLocal = countIntl(() => {
      for (const ts of burstOlder) formatMessageTime(ts, nextDayNow);
    });
    expect(rolloverLocal.formatToPartsCalls).toBe(0);
    expect(rolloverLocal.formatCalls).toBe(0);

    // 3. Explicit timeZone: single-pass formatToParts + minute cache cuts 480 baseline calls to <= 32 cold / <= 1 rollover.
    const ny: MessageTimeFormat = { locale: 'en-US', timeZone: 'America/New_York' };
    const tzOlder = Array.from({ length: 120 }, (_, i) => baseNow - 12 * 86_400_000 - i * 15_000);
    const coldTz = countIntl(() => {
      for (const ts of tzOlder) formatMessageTime(ts, baseNow, ny);
    });
    expect(coldTz.formatToPartsCalls).toBeLessThanOrEqual(32);
    expect(coldTz.formatCalls).toBeLessThanOrEqual(31);

    const rolloverTz = countIntl(() => {
      for (const ts of tzOlder) formatMessageTime(ts, nextDayNow, ny);
    });
    expect(rolloverTz.formatToPartsCalls).toBeLessThanOrEqual(1);
    expect(rolloverTz.formatCalls).toBe(0);

    // 4. Bounded cache stays accurate even after evicting past 2,048 distinct minute entries.
    const overflowBase = Date.UTC(2028, 8, 15, 12, 0, 0);
    const firstTs = overflowBase - 20 * 86_400_000;
    const firstLabel = formatMessageTime(firstTs, overflowBase);
    for (let i = 1; i <= 2_200; i += 1) {
      formatMessageTime(firstTs - i * 60_000, overflowBase);
    }
    expect(formatMessageTime(firstTs, overflowBase)).toBe(firstLabel);

    // 5. Local timezone offset change misses the minute cache instead of serving a stale entry.
    const tzChangeTs = Date.UTC(2028, 9, 10, 12, 0, 0);
    const tzChangeNow = Date.UTC(2028, 9, 25, 12, 0, 0);
    formatMessageTime(tzChangeTs, tzChangeNow);
    const origOffset = Date.prototype.getTimezoneOffset;
    const shiftedOffset = new Date(tzChangeTs).getTimezoneOffset() + 60;
    Date.prototype.getTimezoneOffset = function () {
      return shiftedOffset;
    };
    try {
      const afterOffsetChange = countIntl(() => {
        formatMessageTime(tzChangeTs, tzChangeNow);
      });
      expect(afterOffsetChange.formatCalls).toBeGreaterThanOrEqual(1);
    } finally {
      Date.prototype.getTimezoneOffset = origOffset;
    }
  });
});

describe('the full time and the machine-readable value', () => {
  it('states the weekday, date, seconds and time zone', () => {
    const full = plain(formatFullMessageTime(utc('2026-06-10T14:45:07'), EN));
    expect(full).toBe('Wednesday, June 10, 2026 at 2:45:07 PM UTC');
    expect(plain(formatFullMessageTime(utc('2026-06-10T14:45:07'), EN_24))).toBe(
      'Wednesday, June 10, 2026 at 14:45:07 UTC',
    );
  });

  it('gives an ISO 8601 value for the datetime attribute', () => {
    expect(messageTimeIso(utc('2026-06-10T14:45:07'))).toBe('2026-06-10T14:45:07.000Z');
  });
});

describe('validTimeMs', () => {
  it('treats a missing, zero, negative or non-finite time as no time', () => {
    expect(validTimeMs(1_781_102_707_000)).toBe(1_781_102_707_000);
    expect(validTimeMs(null)).toBeNull();
    expect(validTimeMs(undefined)).toBeNull();
    expect(validTimeMs(0)).toBeNull();
    expect(validTimeMs(-5)).toBeNull();
    expect(validTimeMs(Number.NaN)).toBeNull();
    expect(validTimeMs(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('parseShowMessageTimestamps', () => {
  it('is on unless it was turned off', () => {
    expect(parseShowMessageTimestamps(undefined)).toBe(true);
    expect(parseShowMessageTimestamps(null)).toBe(true);
    expect(parseShowMessageTimestamps(true)).toBe(true);
    expect(parseShowMessageTimestamps('no')).toBe(true);
    expect(parseShowMessageTimestamps(false)).toBe(false);
  });
});

describe('message usage helpers', () => {
  it('defaults showMessageUsage to on unless explicitly false', () => {
    expect(parseShowMessageUsage(undefined)).toBe(true);
    expect(parseShowMessageUsage(null)).toBe(true);
    expect(parseShowMessageUsage(true)).toBe(true);
    expect(parseShowMessageUsage(false)).toBe(false);
  });

  it('computes total tokens from RunUsage', () => {
    expect(usageTotalTokens(null)).toBeNull();
    expect(usageTotalTokens({})).toBeNull();
    expect(usageTotalTokens({ total_tokens: 77_400 })).toBe(77_400);
    expect(usageTotalTokens({ input_tokens: 1200, output_tokens: 640 })).toBe(1840);
    expect(usageTotalTokens({ input_tokens: 0, output_tokens: 0 })).toBeNull();
  });

  it('formats compact usage pill labels', () => {
    expect(formatMessageUsageLabel(77_400)).toBe('Usage 77.4k tok');
    expect(formatMessageUsageLabel(842)).toBe('Usage 842 tok');
    expect(formatMessageUsageLabel(1_250_000)).toBe('Usage 1.2M tok');
    expect(formatMessageUsageLabel(0)).toBeNull();
    expect(formatMessageUsageLabel(null)).toBeNull();
  });
});

describe('the day watch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('measures the time to the next local midnight', () => {
    const lateEvening = new Date(2026, 5, 10, 23, 59, 50).getTime();
    expect(msUntilNextDay(lateEvening)).toBe(10_000);
    expect(msUntilNextDay(new Date(2026, 5, 10, 0, 0, 0).getTime())).toBe(86_400_000);
    expect(localDayKey(lateEvening)).toBe(new Date(2026, 5, 10).getTime());
  });

  it('reports each new day with one timer, and none after it is stopped', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 10, 23, 59, 50));
    const seen: number[] = [];
    const stop = watchDayChange((nowMs) => seen.push(new Date(nowMs).getDate()), { doc: null });
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(9_000);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect(seen).toEqual([11]);
    // Still one timer, now waiting for the midnight after.
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(86_400_000);
    expect(seen).toEqual([11, 12]);

    stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3 * 86_400_000);
    expect(seen).toEqual([11, 12]);
  });

  it('looks at the clock again when the window comes back after sleeping through midnight', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 10, 22, 0, 0));
    const listeners: Array<() => void> = [];
    const doc = {
      visibilityState: 'visible' as DocumentVisibilityState,
      addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.splice(listeners.indexOf(listener), 1);
      },
    };
    const seen: number[] = [];
    const stop = watchDayChange((nowMs) => seen.push(new Date(nowMs).getDate()), {
      doc: doc as unknown as Document,
    });
    expect(listeners).toHaveLength(1);

    // The clock moves on without the timer firing, as after a suspended computer.
    vi.setSystemTime(new Date(2026, 5, 11, 7, 0, 0));
    expect(seen).toEqual([]);
    listeners[0]();
    expect(seen).toEqual([11]);
    expect(vi.getTimerCount()).toBe(1);

    // Returning to view on the same day reports nothing.
    listeners[0]();
    expect(seen).toEqual([11]);

    stop();
    expect(listeners).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('stylesheet contract', () => {
  async function rule(selector: string): Promise<string> {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const css = fs.readFileSync(new URL('./app.css', new URL('../', import.meta.url)), 'utf8');
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    return match ? match[1] : '';
  }

  it('hangs time and Copy under your message and leaves them out of copied text', async () => {
    const meta = await rule('.iris-msg-meta');
    expect(meta).toMatch(/display:\s*flex/);
    // Selecting across messages and copying leaves names and times behind.
    expect(meta).toMatch(/[^-]user-select:\s*none/);
    const user = await rule('.iris-msg-meta-user');
    expect(user).toMatch(/position:\s*absolute/);
    expect(user).toMatch(/top:\s*calc\(100% \+ \d+px\)/);
    expect(user).toMatch(/right:\s*0/);
    // The bubble keeps the room for the line below it.
    expect(await rule('.iris-bubble-meta')).toMatch(/margin-bottom:/);
    // In a reply the line is part of the bubble.
    expect(await rule('.iris-msg-meta-assistant')).not.toMatch(/position:/);
  });

  it('follows the chat text size and uses theme tokens only', async () => {
    const time = await rule('.iris-msg-time');
    // Scaled with the chat text size, with a floor so it stays readable at the smallest size.
    expect(await rule('.iris-msg-meta')).toMatch(/font-size:\s*max\(10px, calc\([\d.]+px \* var\(--iris-text-scale, 1\)\)\)/);
    expect(time).toMatch(/color:\s*var\(--text-dim\)/);
    for (const selector of ['.iris-msg-time', '.iris-msg-time:hover', '.iris-msg-time:focus-visible', '.iris-msg-time:focus-visible::after']) {
      const body = await rule(selector);
      expect(body, selector).not.toBe('');
      expect(body, selector).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    }
  });
});
