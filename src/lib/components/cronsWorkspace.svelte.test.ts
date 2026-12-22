// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { AgentConfig, HostConfig, JobRecord } from '../types';

const ipc = vi.hoisted(() => ({
  listAllJobs: vi.fn(),
  createJob: vi.fn(),
  patchJob: vi.fn(),
  deleteJob: vi.fn(),
  pauseJob: vi.fn(),
  resumeJob: vi.fn(),
  runJobNow: vi.fn(),
  listenCronChanged: vi.fn(),
}));

vi.mock('../ipc', () => ipc);

import CronsWorkspace from './CronsWorkspace.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:local' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
];

const JOB_WITH_TZ: JobRecord = {
  id: 'job-tz-1',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  name: 'Morning brief',
  prompt: 'Summarize inbox',
  scheduleDisplay: '0 8 * * 1-5',
  schedule: { kind: 'cron', expr: '0 8 * * 1-5' },
  timezone: 'America/Chicago',
  enabled: true,
  state: 'scheduled',
  model: null,
  provider: null,
  nextRunAt: null,
  lastRunAt: null,
  pausedReason: null,
};

const mounted: Array<ReturnType<typeof mount>> = [];

async function settle() {
  flushSync();
  await tick();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  await tick();
}

function renderCrons() {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(CronsWorkspace, { target, props: { hosts: HOSTS, agents: AGENTS } }));
  return target;
}

function buttonByText(root: ParentNode, label: string): HTMLButtonElement {
  const match = Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
  if (!match) throw new Error(`Button not found: ${label}`);
  return match;
}

beforeEach(() => {
  ipc.listAllJobs.mockReset().mockResolvedValue({ jobs: [JOB_WITH_TZ], errors: [] });
  ipc.createJob.mockReset().mockResolvedValue({});
  ipc.patchJob.mockReset().mockResolvedValue({});
  ipc.deleteJob.mockReset().mockResolvedValue({});
  ipc.pauseJob.mockReset().mockResolvedValue({});
  ipc.resumeJob.mockReset().mockResolvedValue({});
  ipc.runJobNow.mockReset().mockResolvedValue({});
  ipc.listenCronChanged.mockReset().mockResolvedValue(() => {});
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

function timezoneInput(root: HTMLElement): HTMLInputElement | null {
  const label = [...root.querySelectorAll('label')].find((el) => el.textContent?.includes('Timezone'));
  return label?.querySelector('input') ?? null;
}

describe('CronsWorkspace edit dialog', () => {
  it('shows the saved timezone on the row, prefills it in Edit, and preserves or clears it on save', async () => {
    const root = renderCrons();
    await settle();

    expect(root.textContent).toContain('America/Chicago');

    buttonByText(root, 'Edit').click();
    await settle();

    const dialog = root.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    const tzInput = timezoneInput(root);
    // The hint is this computer's own zone.
    expect(tzInput?.placeholder).toBe(`e.g. ${new Intl.DateTimeFormat().resolvedOptions().timeZone}`);
    expect(tzInput?.value).toBe('America/Chicago');

    // Saving without changing timezone preserves it.
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob).toHaveBeenCalledWith('agent-alpha', 'job-tz-1', {
      name: 'Morning brief',
      schedule: '0 8 * * 1-5',
      prompt: 'Summarize inbox',
      timezone: 'America/Chicago',
    });

    // Clearing the timezone sends an explicit empty string so the gateway resets to profile default.
    ipc.patchJob.mockClear();
    buttonByText(root, 'Edit').click();
    await settle();
    const tzInput2 = timezoneInput(root)!;
    tzInput2.value = '';
    tzInput2.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob).toHaveBeenCalledWith('agent-alpha', 'job-tz-1', {
      name: 'Morning brief',
      schedule: '0 8 * * 1-5',
      prompt: 'Summarize inbox',
      timezone: '',
    });
  });

  it('closes the edit modal on Escape', async () => {
    const root = renderCrons();
    await settle();

    buttonByText(root, 'Edit').click();
    await settle();
    expect(root.querySelector('[role="dialog"]')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('CronsWorkspace opened on one job', () => {
  const OTHER: JobRecord = { ...JOB_WITH_TZ, id: 'job-other', name: 'Evening digest', running: true };

  it('shows only that job until Show all jobs, and takes the request once', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: [JOB_WITH_TZ, OTHER], errors: [] });
    const taken = vi.fn();
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(CronsWorkspace, {
        target,
        props: {
          hosts: HOSTS,
          agents: AGENTS,
          focusJob: { agentId: 'agent-alpha', jobId: 'job-other' },
          onFocusJobTaken: taken,
        },
      }),
    );
    await settle();

    expect(taken).toHaveBeenCalledTimes(1);
    expect(target.querySelector('[data-crons-focus]')).not.toBeNull();
    expect(target.textContent).toContain('Evening digest');
    expect(target.textContent).not.toContain('Morning brief');
    // The gateway lists a run of it in progress.
    expect(target.textContent).toContain('Running');

    buttonByText(target, 'Show all jobs').click();
    await settle();
    expect(target.querySelector('[data-crons-focus]')).toBeNull();
    expect(target.textContent).toContain('Morning brief');
  });

  it('says so when the job is no longer listed', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(CronsWorkspace, {
        target,
        props: { hosts: HOSTS, agents: AGENTS, focusJob: { agentId: 'agent-alpha', jobId: 'job-gone' } },
      }),
    );
    await settle();
    expect(target.textContent).toContain('This job is no longer listed');
  });
});
