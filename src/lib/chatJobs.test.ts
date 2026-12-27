import { describe, expect, it, vi } from 'vitest';
import { _resetJobDateFormattersForTest } from './jobSchedule';
import {
  CHAT_JOBS_DUE_GRACE_MS,
  CHAT_JOBS_DUE_POLL_MS,
  CHAT_JOBS_MAX_WAIT_MS,
  ENDED_JOB_SHOWN_MS,
  nextReadDelay,
  chatJobStatus,
  failedFirst,
  formatJobTime,
  isJobTool,
  jobsForChat,
  lastRunResult,
  lastRunVerdict,
  needsDuePoll,
  popoverJobs,
  runOfLastResult,
  runResultLine,
  summarizeChatJobs,
} from './chatJobs';
import type { JobRecord } from './types';

const NOW = Date.parse('2030-03-14T22:00:00Z');
const inMinutes = (m: number) => new Date(NOW + m * 60_000).toISOString();

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    name: 'Research batch 1',
    prompt: 'Run batch 1.',
    scheduleDisplay: 'once at 1:40 AM',
    schedule: { kind: 'once' },
    enabled: true,
    state: 'scheduled',
    model: null,
    provider: null,
    nextRunAt: inMinutes(220),
    lastRunAt: null,
    pausedReason: null,
    lastStatus: null,
    lastError: null,
    running: false,
    originChatId: 'session-a',
    originPlatform: 'local',
    ...over,
  };
}

describe('jobsForChat (origin-to-session matching)', () => {
  const chat = { agentId: 'agent-alpha', id: 'session-a' };

  it('keeps the jobs the chat created on the same agent', () => {
    const mine = job({ id: 'mine' });
    const otherChat = job({ id: 'other-chat', originChatId: 'session-b' });
    const otherAgent = job({ id: 'other-agent', agentId: 'agent-beta' });
    const noOrigin = job({ id: 'no-origin', originChatId: null });
    expect(jobsForChat([mine, otherChat, otherAgent, noOrigin], chat).map((j) => j.id)).toEqual(['mine']);
  });

  it('matches nothing for a chat without an id', () => {
    expect(jobsForChat([job({ originChatId: '' })], { agentId: 'agent-alpha', id: '' })).toEqual([]);
  });

  it('does not match a job from a messaging chat whose chat id is not a session id', () => {
    const telegram = job({ originChatId: '-100123', originPlatform: 'telegram' });
    expect(jobsForChat([telegram], chat)).toEqual([]);
  });
});

describe('isJobTool', () => {
  it('knows the job tools and nothing else', () => {
    expect(isJobTool('cronjob_manage')).toBe(true);
    expect(isJobTool('cronjob')).toBe(true);
    expect(isJobTool('cronjobs_report')).toBe(false);
    expect(isJobTool('terminal')).toBe(false);
    expect(isJobTool(null)).toBe(false);
  });
});

describe('summarizeChatJobs (chip state)', () => {
  it('is hidden without jobs', () => {
    expect(summarizeChatJobs([], NOW).kind).toBe('none');
  });

  it('shows scheduled jobs with the next run', () => {
    const chip = summarizeChatJobs(
      [job({ id: 'a', nextRunAt: inMinutes(220) }), job({ id: 'b', nextRunAt: inMinutes(90) })],
      NOW,
    );
    expect(chip.kind).toBe('scheduled');
    expect(chip.label).toMatch(/^2 scheduled · next /);
    expect(chip.short).toBe('2 scheduled');
    // The earliest of the two.
    const earliest = new Date(NOW + 90 * 60_000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    expect(chip.label).toContain(earliest);
  });

  it('says running only when the gateway lists a live run', () => {
    const due = job({ id: 'due', nextRunAt: inMinutes(-3) });
    expect(summarizeChatJobs([due], NOW).kind).toBe('scheduled');
    expect(summarizeChatJobs([due], NOW).label).toMatch(/due /);

    const chip = summarizeChatJobs([job({ id: 'live', running: true }), job({ id: 'later' })], NOW);
    expect(chip.kind).toBe('running');
    expect(chip.label).toMatch(/^1 running · 1 scheduled · next /);
  });

  it('turns to error when the last run of an active job failed', () => {
    const chip = summarizeChatJobs([job({ lastStatus: 'error', lastError: 'boom' }), job({ id: 'b' })], NOW);
    expect(chip.kind).toBe('error');
    expect(chip.label).toMatch(/· 1 failed$/);
    expect(chip.description).toContain('the last run of one job failed');
  });

  it('is hidden when the only jobs are paused or ended long ago', () => {
    const paused = job({ id: 'p', enabled: false, state: 'paused', nextRunAt: null, pausedReason: 'Paused by the user.' });
    const old = job({
      id: 'e',
      enabled: false,
      state: 'completed',
      nextRunAt: null,
      lastRunAt: new Date(NOW - ENDED_JOB_SHOWN_MS - 60_000).toISOString(),
    });
    const chip = summarizeChatJobs([paused, old], NOW);
    expect(chip.kind).toBe('none');
    expect(chip.paused).toBe(1);
  });

  it('turns quiet once every job has ended, for a few hours', () => {
    const ok = job({ id: 'a', enabled: false, state: 'completed', nextRunAt: null, lastRunAt: inMinutes(-90), lastStatus: 'ok' });
    const bad = job({ id: 'b', enabled: false, state: 'completed', nextRunAt: null, lastRunAt: inMinutes(-30), lastStatus: 'error' });
    const chip = summarizeChatJobs([ok, bad], NOW);
    expect(chip.kind).toBe('ended');
    expect(chip.short).toBe('2 ended');
    // The later of the two runs, and the failure.
    const later = new Date(NOW - 30 * 60_000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    expect(chip.label).toBe(`2 ended · ran ${later} · 1 failed`);
    // An active job takes over the chip.
    expect(summarizeChatJobs([ok, job({ id: 'c' })], NOW).kind).toBe('scheduled');
  });

  it('mentions paused jobs next to active ones without counting them as scheduled', () => {
    const chip = summarizeChatJobs([job(), job({ id: 'p', enabled: false, state: 'paused' })], NOW);
    expect(chip.short).toBe('1 scheduled');
    expect(chip.description).toContain('1 paused');
  });

  it('never calls an enabled job paused, as the gateway does not', () => {
    expect(chatJobStatus(job({ state: 'paused', enabled: true }))).toBe('paused');
    expect(chatJobStatus(job({ state: 'scheduled', enabled: false }))).toBe('paused');
    expect(chatJobStatus(job({ state: 'completed', enabled: false }))).toBe('ended');
    expect(chatJobStatus(job({ running: true, state: 'scheduled' }))).toBe('running');
  });
});

describe('formatJobTime', () => {
  it('names the year of a date in another year, so a run a year away never reads as today', () => {
    const now = new Date(2030, 11, 17, 9, 0).getTime();
    const nextYear = new Date(2031, 11, 17, 1, 0).toISOString();
    const laterThisYear = new Date(2030, 11, 28, 1, 0).toISOString();
    expect(formatJobTime(nextYear, now)).toContain('2031');
    expect(formatJobTime(laterThisYear, now)).not.toContain('2030');
    expect(formatJobTime(null, now)).toBeNull();
  });

  it('matches uncached toLocale* output across today, weekday, same-year, other-year, DST, leap year, and invalid dates', () => {
    const now = Date.parse('2026-06-15T14:00:00Z');
    const cases = [
      '2026-06-15T15:30:00Z', // today
      '2026-06-18T09:15:00Z', // within 6 days
      '2026-03-08T07:30:00Z', // US DST spring forward (same year, >6d)
      '2026-11-01T06:30:00Z', // US DST fall back (same year, >6d)
      '2024-02-29T23:45:00Z', // leap year (other year)
      '2028-02-29T00:15:00Z', // leap year (other year)
    ];
    const nowDate = new Date(now);
    for (const iso of cases) {
      const at = new Date(iso);
      const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      let expected: string;
      if (at.toDateString() === nowDate.toDateString()) {
        expected = time;
      } else if (Math.abs(at.getTime() - now) / 86_400_000 < 6) {
        expected = `${at.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
      } else {
        const date = at.toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
          ...(at.getFullYear() === nowDate.getFullYear() ? {} : { year: 'numeric' }),
        });
        expected = `${date}, ${time}`;
      }
      expect(formatJobTime(iso, now)).toBe(expected);
    }
    expect(formatJobTime(undefined, now)).toBeNull();
    expect(formatJobTime('', now)).toBeNull();
    expect(formatJobTime('not-a-date', now)).toBeNull();
  });

  it('reuses cached Intl.DateTimeFormat instances across 100 calls spanning all branches', () => {
    _resetJobDateFormattersForTest();
    const dtfSpy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const now = Date.parse('2026-06-15T14:00:00Z');
      const isos = Array.from({ length: 100 }, (_, i) => {
        const offsetHours =
          i % 4 === 0 ? 1 : i % 4 === 1 ? 48 : i % 4 === 2 ? -24 * 30 : 24 * 400;
        return new Date(now + offsetHours * 3_600_000 + i * 60_000).toISOString();
      });
      for (const iso of isos) formatJobTime(iso, now);
      // At most 4 formatters: time, weekday, month+day, month+day+year
      expect(dtfSpy.mock.calls.length).toBeLessThanOrEqual(4);
      const afterFirst = dtfSpy.mock.calls.length;
      for (const iso of isos) formatJobTime(iso, now);
      expect(dtfSpy.mock.calls.length).toBe(afterFirst);
    } finally {
      dtfSpy.mockRestore();
    }
  });
});

describe('popoverJobs', () => {
  it('lists running first, then by next run, and drops jobs that ended long ago', () => {
    const later = job({ id: 'later', nextRunAt: inMinutes(300) });
    const sooner = job({ id: 'sooner', nextRunAt: inMinutes(30) });
    const live = job({ id: 'live', running: true, nextRunAt: inMinutes(600) });
    const paused = job({ id: 'paused', enabled: false, state: 'paused', nextRunAt: null });
    const endedRecently = job({ id: 'recent', state: 'completed', enabled: false, lastRunAt: inMinutes(-30) });
    const endedLongAgo = job({
      id: 'old',
      state: 'completed',
      enabled: false,
      lastRunAt: new Date(NOW - ENDED_JOB_SHOWN_MS - 60_000).toISOString(),
    });
    expect(popoverJobs([later, endedLongAgo, paused, sooner, endedRecently, live], NOW).map((j) => j.id)).toEqual([
      'live',
      'sooner',
      'later',
      'paused',
      'recent',
    ]);
  });
});

describe('needsDuePoll', () => {
  it('polls only while a job runs or a scheduled run is past due', () => {
    expect(needsDuePoll([job()], NOW)).toBe(false);
    expect(needsDuePoll([job({ nextRunAt: inMinutes(-1) })], NOW)).toBe(true);
    expect(needsDuePoll([job({ running: true })], NOW)).toBe(true);
    expect(needsDuePoll([job({ enabled: false, state: 'paused', nextRunAt: inMinutes(-1) })], NOW)).toBe(false);
  });
});

describe('nextReadDelay', () => {
  it('reads once just after the earliest run comes due, then every minute while due or running', () => {
    expect(nextReadDelay([job({ nextRunAt: inMinutes(3) })], NOW)).toBe(3 * 60_000 + CHAT_JOBS_DUE_GRACE_MS);
    expect(nextReadDelay([job({ nextRunAt: inMinutes(-1) })], NOW)).toBe(CHAT_JOBS_DUE_POLL_MS);
    expect(nextReadDelay([job({ running: true })], NOW)).toBe(CHAT_JOBS_DUE_POLL_MS);
    expect(nextReadDelay([job({ nextRunAt: inMinutes(60 * 24 * 30) })], NOW)).toBe(CHAT_JOBS_MAX_WAIT_MS);
  });

  it('reads again when a shown finished job ages out, and never without anything to wait for', () => {
    const ended = job({ enabled: false, state: 'completed', nextRunAt: null, lastRunAt: inMinutes(-60) });
    expect(nextReadDelay([ended], NOW)).toBe(ENDED_JOB_SHOWN_MS - 60 * 60_000 + 1_000);
    expect(nextReadDelay([job({ enabled: false, state: 'paused', nextRunAt: null })], NOW)).toBeNull();
    expect(nextReadDelay([], NOW)).toBeNull();
  });
});

describe('lastRunResult', () => {
  it('reads ok, an error with its message, and nothing before a run', () => {
    expect(lastRunResult(job())).toBeNull();
    expect(lastRunResult(job({ lastStatus: 'ok' }))).toEqual({ ok: true, text: 'ok' });
    expect(lastRunResult(job({ lastStatus: 'error', lastError: '  rate\nlimited ' }))).toEqual({
      ok: false,
      text: 'error: rate limited',
    });
    const long = lastRunResult(job({ lastStatus: 'error', lastError: 'x'.repeat(400) }), 20);
    expect(long?.text.length).toBeLessThanOrEqual('error: '.length + 20);
  });
});

describe('the last run on the Schedules page', () => {
  const ran = inMinutes(-60);

  it('calls a run a success only when the gateway does', () => {
    const verdict = (over: Partial<JobRecord>) => lastRunVerdict(job({ lastRunAt: ran, ...over }))?.verdict;
    expect(verdict({ lastStatus: 'ok' })).toBe('ok');
    expect(verdict({ lastStatus: 'error', lastError: 'boom' })).toBe('failed');
    expect(verdict({ lastStatus: null })).toBe('unknown');
    expect(verdict({ lastStatus: 'delivery_failed' })).toBe('unknown');
    expect(verdict({ lastStatus: 'something_new' })).toBe('unknown');
    expect(lastRunVerdict(job())).toBeNull();
  });

  it('gives the reason of a failure, or says there is none', () => {
    expect(lastRunVerdict(job({ lastStatus: 'error', lastError: 'Log\n not found' }))?.text).toBe('Log not found');
    expect(lastRunVerdict(job({ lastStatus: 'timeout' }))?.text).toContain('gave no reason');
  });

  it('lists failed jobs first and keeps the order otherwise', () => {
    const list = [job({ id: 'a' }), job({ id: 'b', lastStatus: 'error' }), job({ id: 'c' }), job({ id: 'd', lastStatus: 'error' })];
    expect(failedFirst(list).map((j) => j.id)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('takes the finished run the job reports, never another one', () => {
    const secs = (m: number) => (NOW + m * 60_000) / 1000;
    const run = (from: number, to: number | null, over = {}) => ({
      sessionId: `run${from}`, startedAt: secs(from), endedAt: to === null ? null : secs(to), running: false, ...over,
    });
    const done = job({ lastRunAt: ran });
    expect(runOfLastResult(done, [run(-65, -61), run(-1500, -1495)])?.sessionId).toBe('run-65');
    // One in progress is not the last result.
    expect(runOfLastResult(done, [run(-2, null, { running: true }), run(-65, -61)])?.sessionId).toBe('run-65');
    // The run itself is missing: yesterday's is not offered in its place.
    expect(runOfLastResult(done, [run(-1500, -1495)])).toBeNull();
    // A newer run than the job's record.
    expect(runOfLastResult(done, [run(-10, -5), run(-65, -61)])).toBeNull();
    expect(runOfLastResult(job(), [run(-65, -61)])).toBeNull();
    expect(runOfLastResult(done, [])).toBeNull();
  });

  it('reads the first line of the final reply as plain text', () => {
    const line = (content: unknown, over = {}) => runResultLine([{ role: 'assistant', content, ...over }]);
    expect(line('## **All good.** See [the log](https://example.com/log)\nMore')).toBe('All good. See the log');
    expect(line('---\n\n- `vite` is out of date')).toBe('vite is out of date');
    expect(line([{ type: 'text', text: '3 broken links found.' }])).toBe('3 broken links found.');
    expect(line('[SILENT]')).toBe('Nothing to report.');
    expect(line('MEDIA:/workspace/report.png\nThe report is ready.')).toBe('The report is ready.');
    expect(line('x'.repeat(300))).toHaveLength(200);
    expect(line('')).toBeNull();
    expect(line('Checking.', { tool_calls: [{ id: 'c1' }] })).toBeNull();
    expect(runResultLine([{ role: 'user', content: 'Check the log.' }])).toBeNull();
    expect(runResultLine([])).toBeNull();
  });
});
