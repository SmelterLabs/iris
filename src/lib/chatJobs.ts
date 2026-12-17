import type { JobRecord } from './types';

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
export function formatJobTime(iso: string | null | undefined, nowMs: number): string | null {
  const ms = timeOf(iso);
  if (ms === null) return null;
  const at = new Date(ms);
  const now = new Date(nowMs);
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return time;
  const days = Math.abs(ms - nowMs) / 86_400_000;
  if (days < 6) return `${at.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  const date = at.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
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

/** The last run's outcome in a few words: `ok`, `error: <message>`, or null before any run. */
export function lastRunResult(job: JobRecord, maxLength = 140): { ok: boolean; text: string } | null {
  const status = lower(job.lastStatus);
  if (jobLastRunFailed(job)) {
    const message = (job.lastError ?? '').replace(/\s+/g, ' ').trim();
    const cut = message.length > maxLength ? `${message.slice(0, maxLength - 1)}…` : message;
    return { ok: false, text: cut ? `error: ${cut}` : 'error' };
  }
  if (!status) return null;
  return { ok: status === 'ok' || status === 'success' || status === 'completed', text: status };
}
