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

  it('keeps the timestamp out of the layout and out of copied text', async () => {
    const time = await rule('.iris-msg-time');
    // Out of flow: the bubble and the transcript keep their size.
    expect(time).toMatch(/position:\s*absolute/);
    // Vertically centred on the bubble, and never wider than the lane kept beside it.
    expect(time).toMatch(/top:\s*50%/);
    expect(time).toMatch(/transform:\s*translateY\(-50%\)/);
    expect(time).toMatch(/max-width:\s*calc\(var\(--iris-msg-time-lane\) - var\(--iris-msg-time-gap\)\)/);
    // Selecting across messages and copying leaves the timestamps behind.
    expect(time).toMatch(/[^-]user-select:\s*none/);
    const bubble = await rule('.iris-bubble-timed');
    expect(bubble).toMatch(/position:\s*relative/);
    // A timed bubble leaves the lane free beside it, even at full width.
    expect(bubble).toMatch(/max-width:\s*min\(\s*100% - var\(--iris-msg-time-lane\)/);
  });

  it('follows the chat text size and uses theme tokens only', async () => {
    const time = await rule('.iris-msg-time');
    // Scaled with the chat text size, with a floor so it stays readable at the smallest size.
    expect(time).toMatch(/font-size:\s*max\(8px, calc\([\d.]+px \* var\(--iris-text-scale, 1\)\)\)/);
    expect(time).toMatch(/color:\s*var\(--text-dim\)/);
    for (const selector of ['.iris-msg-time', '.iris-msg-time:hover', '.iris-msg-time:focus-visible', '.iris-msg-time:focus-visible::after']) {
      const body = await rule(selector);
      expect(body, selector).not.toBe('');
      expect(body, selector).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    }
  });

  it('sits beside the bubble, on the side facing the middle of the chat', async () => {
    // Left of your messages, right of the agent's: outside the bubble's box.
    expect(await rule('.iris-msg-time-user')).toMatch(/right:\s*calc\(100% \+ var\(--iris-msg-time-gap\)\)/);
    expect(await rule('.iris-msg-time-assistant')).toMatch(/left:\s*calc\(100% \+ var\(--iris-msg-time-gap\)\)/);
  });
});
