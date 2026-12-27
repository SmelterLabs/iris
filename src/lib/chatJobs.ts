import { cachedJobDateTimeFormat } from './jobSchedule';
import { extractMessageParts } from './transcript';
import type { JobRecord, JobRun, PersistedMessage } from './types';

/**
 * The scheduled jobs a chat created, and the chip in its header that says so.
 *
 * A gateway stamps each job an agent creates with where it was created (`origin.chat_id`, carried
 * here as `originChatId`). For a chat on the gateway's own surfaces, Iris chats included, that is
 * the creating session's id, so a job belongs to the open chat when it comes from the same agent
 * and its `originChatId` is the session's id. Every status below comes from fields the gateway
 * returns; a job is never called running because of its schedule.
 */

export type ChatJobStatus = 'running' | 'scheduled' | 'paused' | 'ended';

/**
 * The chip: the most urgent thing about the chat's active jobs, `ended` while nothing is active
 * but a job finished within `ENDED_JOB_SHOWN_MS`, else hidden (`none`).
 */
export type ChatJobsChipKind = 'none' | 'running' | 'error' | 'scheduled' | 'ended';

/** A finished job is shown for this long after its last run. */
export const ENDED_JOB_SHOWN_MS = 6 * 3_600_000;

/** How often the chip reads again while a job is running or its next run is past due. */
export const CHAT_JOBS_DUE_POLL_MS = 60_000;

const FAILED_STATUSES = new Set(['error', 'failed', 'failure', 'timeout', 'timed_out']);

export interface ChatRef {
  agentId: string;
  id: string;
}

/** Whether a tool call can create or change scheduled jobs (`cronjob_manage`, older `cronjob`). */
export function isJobTool(tool: string | null | undefined): boolean {
  return typeof tool === 'string' && /^cronjob(?:_|$)/.test(tool.trim());
}

/** The jobs of `all` that the chat created. */
export function jobsForChat(all: readonly JobRecord[], chat: ChatRef): JobRecord[] {
  if (!chat.id) return [];
  return all.filter((job) => job.agentId === chat.agentId && job.originChatId === chat.id);
}

function lower(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function chatJobStatus(job: JobRecord): ChatJobStatus {
  if (job.running) return 'running';
  const state = lower(job.state);
  if (state === 'completed') return 'ended';
  if (!job.enabled || state === 'paused') return 'paused';
  return 'scheduled';
}

/** The last finished run failed, or the gateway holds the job in its error state. */
export function jobLastRunFailed(job: JobRecord): boolean {
  return FAILED_STATUSES.has(lower(job.lastStatus)) || lower(job.state) === 'error';
}

export function isJobActive(job: JobRecord): boolean {
  const status = chatJobStatus(job);
  return status === 'running' || status === 'scheduled';
}

function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * What the popover lists: active and paused jobs, then jobs that ended within
 * `ENDED_JOB_SHOWN_MS`. Running first, then by next run.
 */
export function isRecentlyEnded(job: JobRecord, nowMs: number): boolean {
  if (chatJobStatus(job) !== 'ended') return false;
  const last = timeOf(job.lastRunAt);
  return last !== null && nowMs - last <= ENDED_JOB_SHOWN_MS;
}

export function popoverJobs(jobs: readonly JobRecord[], nowMs: number): JobRecord[] {
  const rank: Record<ChatJobStatus, number> = { running: 0, scheduled: 1, paused: 2, ended: 3 };
  return jobs
    .filter((job) => chatJobStatus(job) !== 'ended' || isRecentlyEnded(job, nowMs))
    .sort((a, b) => {
      const byStatus = rank[chatJobStatus(a)] - rank[chatJobStatus(b)];
      if (byStatus !== 0) return byStatus;
      return (timeOf(a.nextRunAt) ?? Infinity) - (timeOf(b.nextRunAt) ?? Infinity);
    });
}

/**
 * A short local time: today `1:40 AM`, within six days `Thu 1:40 AM`, later `Dec 24, 1:40 AM`,
 * in another year `Dec 17, 2031, 1:40 AM` (so a date a year away never reads as today's).
 */
const JOB_TIME_OPTIONS: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
const JOB_WEEKDAY_OPTIONS: Intl.DateTimeFormatOptions = { weekday: 'short' };
const JOB_MONTH_DAY_OPTIONS: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
const JOB_MONTH_DAY_YEAR_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
};

export function formatJobTime(iso: string | null | undefined, nowMs: number): string | null {
  const ms = timeOf(iso);
  if (ms === null) return null;
  const at = new Date(ms);
  const now = new Date(nowMs);
  const time = cachedJobDateTimeFormat(undefined, undefined, 'clock', JOB_TIME_OPTIONS).format(at);
  if (at.toDateString() === now.toDateString()) return time;
  const days = Math.abs(ms - nowMs) / 86_400_000;
  if (days < 6) {
    return `${cachedJobDateTimeFormat(undefined, undefined, 'job-weekday', JOB_WEEKDAY_OPTIONS).format(at)} ${time}`;
  }
  const sameYear = at.getFullYear() === now.getFullYear();
  const date = cachedJobDateTimeFormat(
    undefined,
    undefined,
    sameYear ? 'job-month-day' : 'job-month-day-year',
    sameYear ? JOB_MONTH_DAY_OPTIONS : JOB_MONTH_DAY_YEAR_OPTIONS,
  ).format(at);
  return `${date}, ${time}`;
}

export interface ChatJobsChip {
  kind: ChatJobsChipKind;
  /** e.g. `2 scheduled · next 1:40 AM`; empty when hidden. */
  label: string;
  /** The counts alone (`2 scheduled`), for a phone-sized header. */
  short: string;
  /** The label with every count spelled out, for assistive technology and the tooltip. */
  description: string;
  running: number;
  scheduled: number;
  failed: number;
  paused: number;
}

export function summarizeChatJobs(jobs: readonly JobRecord[], nowMs: number): ChatJobsChip {
  const active = jobs.filter(isJobActive);
  const running = active.filter((job) => chatJobStatus(job) === 'running').length;
  const scheduled = active.length - running;
  const paused = jobs.filter((job) => chatJobStatus(job) === 'paused').length;
  if (active.length === 0) {
    // Nothing left to wait for: a quiet note of what finished lately, then nothing.
    const ended = jobs.filter((job) => isRecentlyEnded(job, nowMs));
    const failed = ended.filter(jobLastRunFailed).length;
    if (ended.length === 0) {
      return { kind: 'none', label: '', short: '', description: '', running, scheduled, failed, paused };
    }
    const lastMs = Math.max(...ended.map((job) => timeOf(job.lastRunAt) ?? 0));
    const short = `${ended.length} ended`;
    const parts = [short, `ran ${formatJobTime(new Date(lastMs).toISOString(), nowMs)}`];
    if (failed > 0) parts.push(`${failed} failed`);
    const label = parts.join(' · ');
    const description = `Scheduled jobs from this chat: ${label} (nothing still scheduled)`;
    return { kind: 'ended', label, short, description, running, scheduled, failed, paused };
  }
  const failed = active.filter(jobLastRunFailed).length;

  const parts: string[] = [];
  if (running > 0) parts.push(`${running} running`);
  if (scheduled > 0) parts.push(`${scheduled} scheduled`);
  const short = parts.join(' · ');
  const nextMs = active
    .filter((job) => chatJobStatus(job) === 'scheduled')
    .map((job) => timeOf(job.nextRunAt))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b)[0];
  if (nextMs !== undefined) {
    const when = formatJobTime(new Date(nextMs).toISOString(), nowMs);
    parts.push(nextMs > nowMs ? `next ${when}` : `due ${when}`);
  }
  if (failed > 0) parts.push(`${failed} failed`);
  const label = parts.join(' · ');

  const extra: string[] = [];
  if (failed > 0) extra.push(`the last run of ${failed === 1 ? 'one job' : `${failed} jobs`} failed`);
  if (paused > 0) extra.push(`${paused} paused`);
  const description = `Scheduled jobs from this chat: ${label}${extra.length ? ` (${extra.join('; ')})` : ''}`;

  const kind: ChatJobsChipKind = running > 0 ? 'running' : failed > 0 ? 'error' : 'scheduled';
  return { kind, label, short, description, running, scheduled, failed, paused };
}

/**
 * The chip reads again about once a minute only while a job is running or a scheduled job's
 * next run has passed: the moments its state is about to change on the gateway.
 */
export function needsDuePoll(jobs: readonly JobRecord[], nowMs: number): boolean {
  return jobs.some((job) => {
    const status = chatJobStatus(job);
    if (status === 'running') return true;
    if (status !== 'scheduled') return false;
    const next = timeOf(job.nextRunAt);
    return next !== null && next <= nowMs;
  });
}

/** A read this long after a run's time lets the gateway start it first. */
export const CHAT_JOBS_DUE_GRACE_MS = 15_000;
/** The longest single wait for a far-off run; the timer is set again when it fires. */
export const CHAT_JOBS_MAX_WAIT_MS = 12 * 3_600_000;

/**
 * When the chip should read next by itself, or null for never: once a minute while
 * `needsDuePoll`; else once just after the earliest scheduled run comes due (so the label does
 * not keep a passed time) or a shown finished job ages out, whichever is first; else never.
 */
export function nextReadDelay(jobs: readonly JobRecord[], nowMs: number): number | null {
  if (needsDuePoll(jobs, nowMs)) return CHAT_JOBS_DUE_POLL_MS;
  const moments = [
    ...jobs
      .filter((job) => chatJobStatus(job) === 'scheduled')
      .map((job) => timeOf(job.nextRunAt))
      .filter((ms): ms is number => ms !== null && ms > nowMs)
      .map((ms) => ms + CHAT_JOBS_DUE_GRACE_MS),
    ...jobs
      .filter((job) => isRecentlyEnded(job, nowMs))
      .map((job) => (timeOf(job.lastRunAt) ?? nowMs) + ENDED_JOB_SHOWN_MS + 1_000),
  ];
  if (moments.length === 0) return null;
  return Math.min(Math.min(...moments) - nowMs, CHAT_JOBS_MAX_WAIT_MS);
}

function shorten(text: string, maxLength: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

/** The last run's outcome in a few words: `ok`, `error: <message>`, or null before any run. */
export function lastRunResult(job: JobRecord, maxLength = 140): { ok: boolean; text: string } | null {
  const status = lower(job.lastStatus);
  if (jobLastRunFailed(job)) {
    const cut = shorten(job.lastError ?? '', maxLength);
    return { ok: false, text: cut ? `error: ${cut}` : 'error' };
  }
  if (!status) return null;
  return { ok: status === 'ok' || status === 'success' || status === 'completed', text: status };
}

// --- The last run on the Schedules page ------------------------------------------------------

/** `unknown` is every end the gateway does not call a success or a failure. */
export type JobVerdict = 'ok' | 'failed' | 'unknown';

const OTHER_ENDS: Record<string, string> = {
  delivery_failed: 'Finished, but the result could not be delivered.',
  delivery_queued: 'Finished. The result is waiting to be delivered.',
  cancelled: 'Cancelled.',
};

/**
 * How the last run ended, in a sentence; null for a job that has not run. Only a status the
 * gateway reports as a success counts as one.
 */
export function lastRunVerdict(job: JobRecord): { verdict: JobVerdict; text: string } | null {
  if (jobLastRunFailed(job)) {
    return {
      verdict: 'failed',
      text: shorten(job.lastError ?? '', 300) || 'The last run failed. The gateway gave no reason.',
    };
  }
  const result = lastRunResult(job);
  if (result?.ok) return { verdict: 'ok', text: 'Finished.' };
  if (result) return { verdict: 'unknown', text: OTHER_ENDS[result.text] ?? `Ended as “${result.text}”.` };
  return job.lastRunAt
    ? { verdict: 'unknown', text: 'The gateway did not say how the last run ended.' }
    : null;
}

/** Failed jobs first; otherwise in the order given. */
export function failedFirst(jobs: readonly JobRecord[]): JobRecord[] {
  return [...jobs].sort((a, b) => Number(jobLastRunFailed(b)) - Number(jobLastRunFailed(a)));
}

/** The gateway's clocks for a run's end and for the job's last run are read moments apart. */
const SAME_RUN_AFTER_MS = 60_000;
/** Between the end of a run and the job's record of it lies the delivery of its result. */
const SAME_RUN_BEFORE_MS = 15 * 60_000;

/**
 * The run the job's `lastRunAt` and `lastStatus` describe, out of `runs` (newest first). Null
 * when the newest finished run is another one, so a result is never shown beside the wrong run.
 */
export function runOfLastResult(job: JobRecord, runs: readonly JobRun[]): JobRun | null {
  const last = timeOf(job.lastRunAt);
  const run = runs.find((r) => !r.running);
  if (last === null || !run) return null;
  const at = run.endedAt ?? run.startedAt;
  if (at === null || at * 1000 > last + SAME_RUN_AFTER_MS) return null;
  if (run.endedAt !== null && run.endedAt * 1000 < last - SAME_RUN_BEFORE_MS) return null;
  return run;
}

/** The first line of a run's final reply without its Markdown, or null when it ended without one. */
export function runResultLine(messages: readonly PersistedMessage[], maxLength = 200): string | null {
  const reply = messages.at(-1);
  if (!reply || reply.role !== 'assistant' || reply.tool_calls?.length) return null;
  const { text } = extractMessageParts(reply.display_content ?? reply.content);
  // What an agent answers when a scheduled run has nothing to tell.
  if (/^\s*\[SILENT\]\s*$/i.test(text)) return 'Nothing to report.';
  for (const raw of text.split('\n')) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (!/[\p{L}\p{N}]/u.test(line) || /^(?:~~~|MEDIA:)/.test(line)) continue;
    return shorten(line, maxLength);
  }
  return null;
}
