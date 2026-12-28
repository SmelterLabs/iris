// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { JobRecord } from '../types';

const ipc = vi.hoisted(() => ({
  listAgentJobs: vi.fn(),
  listenCronChanged: vi.fn(),
}));

vi.mock('../ipc', () => ipc);

import ChatJobsChip from './ChatJobsChip.svelte';

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    name: 'Research batch 1',
    prompt: 'Run batch 1.',
    scheduleDisplay: 'once at 01:40',
    schedule: null,
    enabled: true,
    state: 'scheduled',
    model: null,
    provider: null,
    nextRunAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    lastRunAt: null,
    pausedReason: null,
    running: false,
    originChatId: 'session-a',
    originPlatform: 'local',
    ...over,
  };
}

const mounted: Array<ReturnType<typeof mount>> = [];
let cronListener: ((event: { hostId: string }) => void) | null = null;

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    flushSync();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
  }
  flushSync();
}

function render(props: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const state = $state({
    agentId: 'agent-alpha',
    hostId: 'host-local',
    sessionId: 'session-a',
    turnActive: false,
    jobToolsDone: 0,
    onOpenInCrons: vi.fn(),
    ...props,
  });
  mounted.push(mount(ChatJobsChip, { target, props: state }));
  return { target, state };
}

const chipEl = () => document.querySelector<HTMLButtonElement>('[data-chat-jobs-chip]');

beforeEach(() => {
  ipc.listAgentJobs.mockReset().mockResolvedValue([]);
  cronListener = null;
  ipc.listenCronChanged.mockReset().mockImplementation(async (fn: (event: { hostId: string }) => void) => {
    cronListener = fn;
    return () => {};
  });
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('ChatJobsChip', () => {
  it('stays hidden when the chat created no active job', async () => {
    ipc.listAgentJobs.mockResolvedValue([
      job({ originChatId: 'session-other' }),
      job({ id: 'paused', enabled: false, state: 'paused' }),
    ]);
    render();
    await settle();
    expect(ipc.listAgentJobs).toHaveBeenCalledWith('agent-alpha');
    expect(chipEl()).toBeNull();
  });

  it('shows the chat jobs and lists them in a popover that links to Crons', async () => {
    const batch = job();
    const failed = job({ id: 'job-2', name: 'Research batch 2', lastStatus: 'error', lastError: 'quota exhausted', lastRunAt: new Date().toISOString() });
    ipc.listAgentJobs.mockResolvedValue([batch, failed, job({ id: 'elsewhere', originChatId: 'session-b' })]);
    const { state } = render();
    await settle();

    const chip = chipEl();
    expect(chip).not.toBeNull();
    expect(chip!.dataset.kind).toBe('error');
    expect(chip!.textContent).toContain('2 scheduled');
    expect(chip!.getAttribute('aria-label')).toContain('the last run of one job failed');

    chip!.click();
    await settle();
    const rows = document.querySelectorAll('[data-chat-job]');
    expect([...rows].map((r) => r.getAttribute('data-chat-job'))).toEqual(['job-1', 'job-2']);
    expect(rows[1].querySelector('[data-last-result="error"]')?.textContent).toBe('error: quota exhausted');

    (rows[1].querySelector('[data-open-in-crons]') as HTMLButtonElement).click();
    await settle();
    expect(state.onOpenInCrons).toHaveBeenCalledWith(failed);
    expect(document.querySelector('[data-chat-jobs-popover]')).toBeNull();
  });

  it('shows running only for a job the gateway lists as running', async () => {
    ipc.listAgentJobs.mockResolvedValue([job({ running: true })]);
    render();
    await settle();
    expect(chipEl()!.dataset.kind).toBe('running');
    expect(chipEl()!.textContent).toContain('1 running');
  });

  it('reads again at the end of a turn and after a job tool call', async () => {
    const { state } = render({ turnActive: true });
    await settle();
    expect(chipEl()).toBeNull();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);

    ipc.listAgentJobs.mockResolvedValue([job()]);
    state.jobToolsDone = 1;
    await settle();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);
    expect(chipEl()).not.toBeNull();

    state.turnActive = false;
    await settle();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(3);
  });

  it('reads again on window focus and on a job change of its own host', async () => {
    render();
    await settle();
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);

    vi.useFakeTimers();
    cronListener?.({ hostId: 'host-remote' });
    vi.advanceTimersByTime(300);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);
    cronListener?.({ hostId: 'host-local' });
    vi.advanceTimersByTime(300);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(3);
  });

  it('polls once a minute only while a job is past due', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    ipc.listAgentJobs.mockResolvedValue([job()]);
    render();
    await vi.advanceTimersByTimeAsync(10);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);

    ipc.listAgentJobs.mockResolvedValue([job({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })]);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(10);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);
    expect(chipEl()!.textContent).toContain('due');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(3);
  });

  it('turns quiet after the last job finished, and lists its result', async () => {
    ipc.listAgentJobs.mockResolvedValue([job({ running: true })]);
    render();
    await settle();
    expect(chipEl()!.dataset.kind).toBe('running');

    ipc.listAgentJobs.mockResolvedValue([
      job({ enabled: false, state: 'completed', nextRunAt: null, lastRunAt: new Date().toISOString(), lastStatus: 'ok' }),
    ]);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(chipEl()!.dataset.kind).toBe('ended');
    expect(chipEl()!.textContent).toContain('1 ended · ran ');
    chipEl()!.click();
    await settle();
    const row = document.querySelector('[data-chat-job="job-1"]')!;
    expect(row.getAttribute('data-status')).toBe('ended');
    expect(row.textContent).toContain('Finished');
    expect(row.textContent).not.toContain('Paused');
    expect(row.querySelector('[data-last-result="ok"]')?.textContent).toBe('ok');
  });

  it('says Finished with the error of a finished job that failed, and Paused for a paused or disabled one', async () => {
    const lastRunAt = new Date().toISOString();
    ipc.listAgentJobs.mockResolvedValue([
      job({ id: 'live' }),
      job({ id: 'failed', enabled: false, state: 'completed', nextRunAt: null, lastRunAt, lastStatus: 'error', lastError: 'disk full' }),
      job({ id: 'paused', enabled: false, state: 'paused' }),
      job({ id: 'disabled', enabled: false, state: null }),
    ]);
    render();
    await settle();
    chipEl()!.click();
    await settle();
    const text = (id: string) => document.querySelector(`[data-chat-job="${id}"]`)!.textContent;
    expect(text('failed')).toContain('Finished');
    expect(text('failed')).toContain('error: disk full');
    expect(text('paused')).toContain('Paused');
    expect(text('disabled')).toContain('Paused');
  });

  it('starts over for another chat without re-fetching jobs on the same agent', async () => {
    ipc.listAgentJobs.mockResolvedValue([job(), job({ id: 'job-b', originChatId: 'session-b' })]);
    const { state } = render();
    await settle();
    expect(chipEl()).not.toBeNull();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);

    state.sessionId = 'session-b';
    await settle();
    expect(chipEl()).not.toBeNull();
    state.sessionId = 'session-c';
    await settle();
    expect(chipEl()).toBeNull();
    state.sessionId = 'session-a';
    await settle();
    expect(chipEl()).not.toBeNull();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);

    // Switching to another agent fetches that agent's jobs.
    state.agentId = 'agent-beta';
    state.sessionId = 'session-beta-1';
    await settle();
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);
    expect(ipc.listAgentJobs).toHaveBeenLastCalledWith('agent-beta');
  });
});
