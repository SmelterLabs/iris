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
  listJobRuns: vi.fn(),
  getSessionMessages: vi.fn(),
}));

vi.mock('../ipc', () => ipc);

import CronsWorkspace from './CronsWorkspace.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuLabels } from '../contextMenus/menuTestKit';
import { formatClock } from '../jobSchedule';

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

function renderCrons(props: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(CronsWorkspace, { target, props: { hosts: HOSTS, agents: AGENTS, ...props } }));
  return target;
}

/** Choose Edit in the ⋯ menu of the first job. */
async function openEdit(root: HTMLElement) {
  root.querySelector<HTMLButtonElement>('button[aria-label^="More actions"]')!.click();
  await settle();
  chooseMenuItem('edit');
  await settle();
}

function typeInto(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  flushSync();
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
  ipc.listJobRuns.mockReset().mockResolvedValue({ supported: true, runs: [] });
  ipc.getSessionMessages.mockReset().mockResolvedValue({ data: [] });
  _resetContextMenuForTest({ desktop: true });
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  _resetContextMenuForTest({ desktop: true });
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

    await openEdit(root);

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
    await openEdit(root);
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

    await openEdit(root);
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

describe('the last result of a job', () => {
  const RAN_AT = '2030-03-14T06:30:00Z';
  const FAILED: JobRecord = {
    ...JOB_WITH_TZ, id: 'job-failed', name: 'Nightly check', lastRunAt: RAN_AT,
    lastStatus: 'error', lastError: 'Log not found at /workspace/demo-app/logs/ingest.log',
  };
  const DONE: JobRecord = { ...JOB_WITH_TZ, id: 'job-done', name: 'Morning audit', lastRunAt: RAN_AT, lastStatus: 'ok' };
  const runs = (sessionId: string | null) => ({
    supported: true,
    runs: [{ sessionId, startedAt: Date.parse(RAN_AT) / 1000 - 90, endedAt: Date.parse(RAN_AT) / 1000 - 2, running: false }],
  });
  const row = (root: HTMLElement, id: string) => root.querySelector<HTMLElement>(`[data-job="${id}"]`)!;
  const result = (root: HTMLElement, id: string) => row(root, id).querySelector<HTMLElement>('[data-last-run]');

  it('lists a failed job first, in red with the reason, one click from its run', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: [DONE, FAILED], errors: [] });
    ipc.listJobRuns.mockImplementation(async (_agent: string, id: string) => runs(`run-of-${id}`));
    ipc.getSessionMessages.mockResolvedValue({ data: [{ role: 'assistant', content: '**No new advisories.**' }] });
    const onOpenRun = vi.fn();
    const root = renderCrons({ onOpenRun });
    await settle();
    await settle();

    expect([...root.querySelectorAll('[data-job]')].map((el) => el.getAttribute('data-job'))).toEqual(['job-failed', 'job-done']);
    expect(row(root, 'job-failed').querySelector('.iris-tint-err')!.textContent).toContain('Last run failed');
    expect(result(root, 'job-failed')!.dataset.lastRun).toBe('failed');
    expect(result(root, 'job-failed')!.textContent).toContain(FAILED.lastError);
    expect(result(root, 'job-done')!.dataset.lastRun).toBe('ok');
    expect(result(root, 'job-done')!.textContent).toContain('No new advisories.');

    buttonByText(row(root, 'job-failed'), 'Open run').click();
    expect(onOpenRun).toHaveBeenCalledWith({ agentId: 'agent-alpha', sessionId: 'run-of-job-failed' });
  });

  it('keeps the paused state of a job whose last run failed', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: [{ ...FAILED, enabled: false, state: 'paused' }], errors: [] });
    const root = renderCrons();
    await settle();
    expect(row(root, 'job-failed').textContent).toContain('Last run failed');
    expect(row(root, 'job-failed').textContent).toContain('Paused');
  });

  it('says when there is no run history, no chat or no known end, and guesses nothing', async () => {
    const UNKNOWN = { ...DONE, id: 'job-unknown', lastStatus: null };
    ipc.listAllJobs.mockResolvedValue({ jobs: [DONE, FAILED, UNKNOWN, JOB_WITH_TZ], errors: [] });
    ipc.listJobRuns.mockImplementation(async (_agent: string, id: string) => {
      if (id === 'job-done') return { supported: false, runs: [] };
      if (id === 'job-failed') return runs(null);
      throw new Error('gateway down');
    });
    const root = renderCrons({ onOpenRun: vi.fn() });
    await settle();
    await settle();
    expect(result(root, 'job-done')!.textContent).toContain('Run history unavailable');
    expect(result(root, 'job-failed')!.textContent).toContain('This run left no chat.');
    expect(result(root, 'job-unknown')!.dataset.lastRun).toBe('unknown');
    expect(result(root, 'job-unknown')!.textContent).toContain('Run history could not be read');
    // It has never run: no result, and nothing is asked.
    expect(result(root, 'job-tz-1')).toBeNull();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(3);
    expect(root.textContent).not.toContain('Open run');
  });

  it('asks for nothing more once the page is closed', async () => {
    const jobs = Array.from({ length: 9 }, (_, i) => ({ ...DONE, id: `job-${i}` }));
    ipc.listAllJobs.mockResolvedValue({ jobs, errors: [] });
    const answers: Array<(value: unknown) => void> = [];
    ipc.listJobRuns.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    renderCrons();
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(4);
    unmount(mounted.pop()!);
    answers.forEach((answer) => answer(runs('run-1')));
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(4);
    expect(ipc.getSessionMessages).not.toHaveBeenCalled();
  });

  it('asks for no history when the list arrives after the page is closed', async () => {
    let answer!: (value: unknown) => void;
    ipc.listAllJobs.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderCrons();
    await settle();
    unmount(mounted.pop()!);
    answer({ jobs: [DONE], errors: [] });
    await settle();
    expect(ipc.listJobRuns).not.toHaveBeenCalled();
  });

  it('reads the history again only after another run', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: [DONE], errors: [] });
    ipc.listJobRuns.mockResolvedValue(runs('run-1'));
    const root = renderCrons();
    await settle();
    buttonByText(root, '↻ Refresh').click();
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(1);
    ipc.listAllJobs.mockResolvedValue({ jobs: [{ ...DONE, lastRunAt: '2030-03-15T06:30:00Z' }], errors: [] });
    buttonByText(root, '↻ Refresh').click();
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(2);
  });
});

describe('a job row', () => {
  it('shows the schedule in words, with the code as its tooltip, and finds it by them', async () => {
    const root = renderCrons();
    await settle();
    const schedule = root.querySelector<HTMLElement>('[data-job-schedule]')!;
    expect(schedule.textContent?.trim()).toBe(`Weekdays at ${formatClock(8, 0)}`);
    expect(schedule.title).toBe('0 8 * * 1-5');
    typeInto(root.querySelector<HTMLInputElement>('input[placeholder="Search jobs…"]')!, 'weekdays');
    expect(root.querySelector('[data-job]')).not.toBeNull();
  });

  it('keeps Run Now and Pause on the row and the rest in the menu', async () => {
    const root = renderCrons();
    await settle();
    const labels = [...root.querySelectorAll('[data-job] button')].map((b) => b.textContent?.trim());
    expect(labels).toEqual(['▶ Run Now', 'Pause', '⋯']);
    root.querySelector<HTMLButtonElement>('button[aria-label^="More actions"]')!.click();
    await settle();
    expect(menuLabels()).toEqual(['Edit', '—', 'Delete']);
  });
});

describe('the day and time picker', () => {
  const field = <T extends HTMLElement>(root: HTMLElement, label: string) =>
    root.querySelector<T>(`[role="dialog"] [aria-label="${label}"]`)!;
  const pressed = (root: HTMLElement) =>
    root.querySelector('[role="dialog"] button[aria-pressed="true"]')!.textContent!.trim();

  async function openNew(root: HTMLElement) {
    buttonByText(root, '+ New Job').click();
    await settle();
    typeInto(root.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder="Daily morning brief"]')!, 'Demo');
    typeInto(root.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!, 'Check.');
  }
  async function create(root: HTMLElement) {
    buttonByText(root, 'Create Job').click();
    await settle();
    return ipc.createJob.mock.calls.at(-1)?.[1].schedule;
  }

  it('creates a job for each setting', async () => {
    const root = renderCrons();
    await settle();

    await openNew(root);
    expect(pressed(root)).toBe('Every day');
    expect(root.querySelector('[data-job-next]')!.textContent).toContain('Next:');
    expect(await create(root)).toBe('0 9 * * *');

    await openNew(root);
    buttonByText(root, 'Weekdays').click();
    flushSync();
    typeInto(field(root, 'Time of day'), '06:30');
    expect(await create(root)).toBe('30 6 * * 1-5');

    await openNew(root);
    buttonByText(root, 'Weekly').click();
    flushSync();
    typeInto(field(root, 'Day of the week'), '5');
    expect(await create(root)).toBe('0 9 * * 5');

    await openNew(root);
    buttonByText(root, 'Every few hours').click();
    flushSync();
    typeInto(field(root, 'Hours between runs'), '6');
    expect(await create(root)).toBe('0 */6 * * *');

    await openNew(root);
    buttonByText(root, 'Custom').click();
    flushSync();
    // It opens on the code of the setting before it.
    expect(field<HTMLInputElement>(root, 'Schedule (cron or interval)').value).toBe('0 9 * * *');
    typeInto(field(root, 'Schedule (cron or interval)'), '0 9 1 * *');
    expect(await create(root)).toBe('0 9 1 * *');
  });

  it('asks for a time before it saves', async () => {
    const root = renderCrons();
    await settle();
    await openNew(root);
    typeInto(field(root, 'Time of day'), '');
    expect(await create(root)).toBeUndefined();
    expect(root.querySelector('[role="dialog"]')!.textContent).toContain('are required');
  });

  it('promises no next run for a gateway on another computer without a time zone', async () => {
    const hosts = [{ ...HOSTS[0], baseUrl: 'http://gateway.example:8642' }];
    const root = renderCrons({ hosts });
    await settle();
    await openNew(root);
    expect(root.querySelector('[data-job-next]')).toBeNull();
    typeInto(timezoneInput(root)!, 'Asia/Tokyo');
    expect(root.querySelector('[data-job-next]')).not.toBeNull();
  });

  it('keeps an interval as it is until its setting changes', async () => {
    const interval = { ...JOB_WITH_TZ, timezone: null, scheduleDisplay: 'every 120m', schedule: { kind: 'interval', minutes: 120 } };
    ipc.listAllJobs.mockResolvedValue({ jobs: [interval], errors: [] });
    const root = renderCrons();
    await settle();
    await openEdit(root);
    expect(pressed(root)).toBe('Every few hours');
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob.mock.calls[0][2].schedule).toBe('every 120m');

    await openEdit(root);
    typeInto(field(root, 'Hours between runs'), '3');
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob.mock.calls[1][2].schedule).toBe('0 */3 * * *');
  });

  it('sends what is typed under Custom, even when it matches the interval of the job', async () => {
    const interval = { ...JOB_WITH_TZ, timezone: null, scheduleDisplay: 'every 2h', schedule: { kind: 'interval', minutes: 120 } };
    ipc.listAllJobs.mockResolvedValue({ jobs: [interval], errors: [] });
    const root = renderCrons();
    await settle();
    await openEdit(root);
    buttonByText(root, 'Custom').click();
    flushSync();
    expect(field<HTMLInputElement>(root, 'Schedule (cron or interval)').value).toBe('every 2h');
    typeInto(field(root, 'Schedule (cron or interval)'), '0 */2 * * *');
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob.mock.calls[0][2].schedule).toBe('0 */2 * * *');
  });

  it('leaves the moment of a one-time job out of an edit that does not change it', async () => {
    const once = {
      ...JOB_WITH_TZ, timezone: null, scheduleDisplay: 'once at 2030-01-01 09:00',
      schedule: { kind: 'once', run_at: '2030-01-01T09:00:00+00:00' },
    };
    ipc.listAllJobs.mockResolvedValue({ jobs: [once], errors: [] });
    const root = renderCrons();
    await settle();
    await openEdit(root);
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob.mock.calls[0][2]).toEqual({ name: 'Morning brief', prompt: 'Summarize inbox' });

    await openEdit(root);
    typeInto(field(root, 'Schedule (cron or interval)'), '2030-02-01T09:00:00+00:00');
    buttonByText(root, 'Save Changes').click();
    await settle();
    expect(ipc.patchJob.mock.calls[1][2].schedule).toBe('2030-02-01T09:00:00+00:00');
  });
});

describe('filters on a phone', () => {
  it('fold behind a button that says how many are in use', async () => {
    const root = renderCrons();
    await settle();
    const toggle = root.querySelector<HTMLButtonElement>('[data-crons-filters]')!;
    const state = root.querySelector<HTMLSelectElement>('select[aria-label="State"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(state.classList.contains('compact:hidden')).toBe(true);
    toggle.click();
    flushSync();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(state.classList.contains('compact:hidden')).toBe(false);
    typeInto(state, 'paused');
    expect(toggle.textContent?.trim()).toBe('Filters (1)');
    expect(root.textContent).toContain('No matching scheduled jobs');
  });
});

describe('lazy last-run fetching and large-list virtualization', () => {
  const RAN_AT = '2030-03-14T06:30:00Z';
  const RAN_TS = Date.parse(RAN_AT) / 1000;
  const TWO_AGENTS: AgentConfig[] = [
    ...AGENTS,
    { id: 'agent-beta', hostId: 'host-local', profile: null, name: 'Beta', color: '#10b981', defaultProject: null },
  ];

  function makeManyJobs(count: number, agents: AgentConfig[] = AGENTS): JobRecord[] {
    return Array.from({ length: count }, (_, i) => {
      const agent = agents[i % agents.length];
      return {
        ...JOB_WITH_TZ,
        id: `job-${i}`,
        agentId: agent.id,
        agentName: agent.name,
        name: `Scheduled monitor #${i}`,
        lastRunAt: RAN_AT,
        lastStatus: 'ok',
      };
    });
  }

  function mockSuccessfulRuns(replyFor: (sessionId: string) => string = (s) => `Reply for ${s}`) {
    ipc.listJobRuns.mockImplementation(async (_agent: string, id: string) => ({
      supported: true,
      runs: [{ sessionId: `sess-${id}`, startedAt: RAN_TS - 30, endedAt: RAN_TS - 2, running: false }],
    }));
    ipc.getSessionMessages.mockImplementation(async (_agent: string, sessionId: string) => ({
      data: [{ role: 'assistant', content: replyFor(sessionId) }],
    }));
  }

  function scrollContainer(root: HTMLElement): HTMLDivElement {
    return root.querySelector<HTMLDivElement>('.overflow-y-auto')!;
  }

  function setViewportHeight(el: HTMLElement, height: number) {
    Object.defineProperty(el, 'clientHeight', { value: height, configurable: true });
    Object.defineProperty(el, 'clientWidth', { value: 1200, configurable: true });
  }

  async function scrollTo(root: HTMLElement, top: number) {
    const el = scrollContainer(root);
    setViewportHeight(el, 800);
    el.scrollTop = top;
    el.dispatchEvent(new Event('scroll'));
    flushSync();
    await tick();
    await new Promise((r) => setTimeout(r, 90));
    await settle();
    await settle();
  }

  it('windows 200 jobs and fetches last-run RPCs only for the visible viewport window', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: makeManyJobs(200), errors: [] });
    mockSuccessfulRuns();
    const root = renderCrons();
    await settle();
    await settle();

    expect(root.querySelector('[data-crons-virtualized="true"]')).not.toBeNull();
    const mountedCards = root.querySelectorAll('[data-job]').length;
    expect(mountedCards).toBeGreaterThan(0);
    expect(mountedCards).toBeLessThanOrEqual(16);

    // Count-based win guard: never issue 200 eager listJobRuns / getSessionMessages calls.
    expect(ipc.listJobRuns.mock.calls.length).toBeGreaterThan(0);
    expect(ipc.listJobRuns.mock.calls.length).toBeLessThanOrEqual(12);
    expect(ipc.getSessionMessages.mock.calls.length).toBe(ipc.listJobRuns.mock.calls.length);
    expect(root.querySelector('[data-job="job-0"]')?.textContent).toContain('Reply for sess-job-0');
    expect(root.querySelector('[data-job="job-199"]')).toBeNull();
  });

  it('bypasses virtualization for small lists (<= 40 jobs) while still lazy-fetching only visible rows', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: makeManyJobs(15), errors: [] });
    mockSuccessfulRuns();
    const root = renderCrons();
    await settle();
    await settle();

    expect(root.querySelector('[data-crons-virtualized]')).toBeNull();
    expect(root.querySelectorAll('[data-job]').length).toBe(15);
    expect(ipc.listJobRuns.mock.calls.length).toBeGreaterThan(0);
    expect(ipc.listJobRuns.mock.calls.length).toBeLessThan(15);
  });

  it('fetches newly visible jobs on scroll and serves previously fetched jobs from cache on scroll back', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: makeManyJobs(100), errors: [] });
    mockSuccessfulRuns();
    const root = renderCrons();
    await settle();
    await settle();

    const initialCalls = ipc.listJobRuns.mock.calls.length;
    expect(initialCalls).toBeLessThanOrEqual(12);

    // Scroll into the middle of the list (~job-45..52).
    await scrollTo(root, 6500);
    const visibleIds = [...root.querySelectorAll('[data-job]')].map((el) => el.getAttribute('data-job'));
    expect(visibleIds).not.toContain('job-0');
    expect(visibleIds.some((id) => id === 'job-48' || id === 'job-49' || id === 'job-50')).toBe(true);
    expect(ipc.listJobRuns.mock.calls.length).toBeGreaterThan(initialCalls);
    const midId = visibleIds[Math.floor(visibleIds.length / 2)]!;
    expect(root.querySelector(`[data-job="${midId}"]`)?.textContent).toContain(`Reply for sess-${midId}`);

    // Scrolling back to the top uses the cache with zero additional RPCs.
    const callsAfterMid = ipc.listJobRuns.mock.calls.length;
    await scrollTo(root, 0);
    expect(ipc.listJobRuns.mock.calls.length).toBe(callsAfterMid);
    expect(root.querySelector('[data-job="job-0"]')?.textContent).toContain('Reply for sess-job-0');
  });

  it('refetches only changed visible jobs on cron-changed and skips unchanged and off-screen jobs', async () => {
    let onCronChanged: (() => void) | null = null;
    ipc.listenCronChanged.mockImplementation(async (cb: () => void) => {
      onCronChanged = cb;
      return () => {};
    });
    const jobs = makeManyJobs(100);
    ipc.listAllJobs.mockResolvedValue({ jobs, errors: [] });
    mockSuccessfulRuns();
    const root = renderCrons();
    await settle();
    await settle();

    ipc.listJobRuns.mockClear();
    ipc.getSessionMessages.mockClear();

    // Mutate one visible job (job-1) and one off-screen job (job-80).
    const newIso = '2030-03-15T06:30:00Z';
    const newTs = Date.parse(newIso) / 1000;
    const updated = jobs.map((j) =>
      j.id === 'job-1' || j.id === 'job-80' ? { ...j, lastRunAt: newIso } : j,
    );
    ipc.listAllJobs.mockResolvedValue({ jobs: updated, errors: [] });
    ipc.listJobRuns.mockImplementation(async (_agent: string, id: string) => ({
      supported: true,
      runs: [{ sessionId: `sess-new-${id}`, startedAt: newTs - 30, endedAt: newTs - 2, running: false }],
    }));
    ipc.getSessionMessages.mockImplementation(async (_agent: string, sessionId: string) => ({
      data: [{ role: 'assistant', content: `Fresh reply ${sessionId}` }],
    }));

    onCronChanged!();
    await new Promise((r) => setTimeout(r, 300));
    await settle();
    await settle();

    // Only job-1 (changed AND visible) was refetched; unchanged visible jobs & off-screen job-80 were skipped.
    expect(ipc.listJobRuns.mock.calls.map((c) => c[1])).toEqual(['job-1']);
    expect(root.querySelector('[data-job="job-1"]')?.textContent).toContain('Fresh reply sess-new-job-1');

    // Scrolling to job-80 fetches its updated run on demand.
    ipc.listJobRuns.mockClear();
    await scrollTo(root, 11000);
    expect(ipc.listJobRuns.mock.calls.map((c) => c[1])).toContain('job-80');
    expect(root.querySelector('[data-job="job-80"]')?.textContent).toContain('Fresh reply sess-new-job-80');
  });

  it('retries failed last-run fetches on online reconnect, refresh, and scroll re-entry without caching permanently', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: makeManyJobs(60), errors: [] });
    ipc.listJobRuns.mockRejectedValue(new Error('network dropped'));
    const root = renderCrons();
    await settle();
    await settle();

    expect(root.querySelector('[data-job="job-0"]')?.textContent).toContain('Run history could not be read');
    const failedCalls = ipc.listJobRuns.mock.calls.length;
    expect(failedCalls).toBeLessThanOrEqual(12);

    // Restore connectivity and trigger browser online event -> visible failed jobs retry automatically.
    mockSuccessfulRuns();
    window.dispatchEvent(new Event('online'));
    await settle();
    await settle();
    expect(root.querySelector('[data-job="job-0"]')?.textContent).toContain('Reply for sess-job-0');
    expect(root.querySelector('[data-job="job-0"]')?.textContent).not.toContain('Run history could not be read');

    // Now fail a scrolled section, scroll away, restore, and scroll back -> retries on re-entry.
    ipc.listJobRuns.mockRejectedValue(new Error('transient drop'));
    await scrollTo(root, 6500);
    const midId = [...root.querySelectorAll('[data-job]')][3]!.getAttribute('data-job')!;
    expect(root.querySelector(`[data-job="${midId}"]`)?.textContent).toContain('Run history could not be read');

    await scrollTo(root, 0);
    mockSuccessfulRuns();
    await scrollTo(root, 6500);
    expect(root.querySelector(`[data-job="${midId}"]`)?.textContent).toContain(`Reply for sess-${midId}`);
  });

  it('cancels stale in-flight fetches when switching agent filter and drops their follow-up messages RPC', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: makeManyJobs(20, TWO_AGENTS), errors: [] });
    const alphaResolvers: Array<(v: unknown) => void> = [];
    ipc.listJobRuns.mockImplementation((agentId: string, id: string) => {
      if (agentId === 'agent-alpha') {
        return new Promise((resolve) => alphaResolvers.push(resolve));
      }
      return Promise.resolve({
        supported: true,
        runs: [{ sessionId: `sess-${id}`, startedAt: RAN_TS - 30, endedAt: RAN_TS - 2, running: false }],
      });
    });
    ipc.getSessionMessages.mockImplementation(async (_agent: string, sessionId: string) => ({
      data: [{ role: 'assistant', content: `Reply ${sessionId}` }],
    }));

    const root = renderCrons({ agents: TWO_AGENTS });
    await settle();
    expect(alphaResolvers.length).toBeGreaterThan(0);

    // Switch agent filter to agent-beta while agent-alpha fetches are still in flight.
    typeInto(root.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!, 'agent-beta');
    await settle();
    await settle();

    // Beta jobs loaded immediately without waiting for alpha.
    expect(root.querySelector('[data-job="job-1"]')?.textContent).toContain('Reply sess-job-1');

    // Resolving abandoned alpha promises must not trigger getSessionMessages for alpha.
    ipc.getSessionMessages.mockClear();
    alphaResolvers.forEach((resolve) =>
      resolve({
        supported: true,
        runs: [{ sessionId: 'sess-stale-alpha', startedAt: RAN_TS - 30, endedAt: RAN_TS - 2, running: false }],
      }),
    );
    await settle();
    expect(ipc.getSessionMessages).not.toHaveBeenCalled();
  });

  it('preserves Pause, Run Now, and search filtering on a virtualized list', async () => {
    ipc.listAllJobs.mockResolvedValue({ jobs: makeManyJobs(60), errors: [] });
    mockSuccessfulRuns();
    const root = renderCrons();
    await settle();
    await settle();

    expect(root.querySelector('[data-crons-virtualized="true"]')).not.toBeNull();
    const firstRow = root.querySelector<HTMLElement>('[data-job="job-0"]')!;
    buttonByText(firstRow, 'Pause').click();
    await settle();
    expect(ipc.pauseJob).toHaveBeenCalledWith('agent-alpha', 'job-0');

    // Narrowing via search drops below threshold, disables virtualization, and shows the matched off-screen job.
    typeInto(root.querySelector<HTMLInputElement>('input[placeholder="Search jobs…"]')!, '#55');
    await settle();
    await settle();
    expect(root.querySelector('[data-crons-virtualized]')).toBeNull();
    expect([...root.querySelectorAll('[data-job]')].map((el) => el.getAttribute('data-job'))).toEqual(['job-55']);
    expect(root.querySelector('[data-job="job-55"]')?.textContent).toContain('Reply for sess-job-55');
  });

  it('refetches when lastStatus changes and retries a failed getSessionMessages call on refresh', async () => {
    const job: JobRecord = { ...JOB_WITH_TZ, id: 'job-s', lastRunAt: RAN_AT, lastStatus: null };
    ipc.listAllJobs.mockResolvedValue({ jobs: [job], errors: [] });
    ipc.listJobRuns.mockResolvedValue({
      supported: true,
      runs: [{ sessionId: 'sess-s', startedAt: RAN_TS - 30, endedAt: RAN_TS - 2, running: false }],
    });
    ipc.getSessionMessages.mockRejectedValue(new Error('temporary read error'));

    const root = renderCrons({ onOpenRun: vi.fn() });
    await settle();
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(1);
    expect(ipc.getSessionMessages).not.toHaveBeenCalled();

    // Status transitions from null to ok at the same lastRunAt -> fingerprint changes and fetches messages.
    ipc.listAllJobs.mockResolvedValue({ jobs: [{ ...job, lastStatus: 'ok' }], errors: [] });
    buttonByText(root, '↻ Refresh').click();
    await settle();
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(2);
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(1);
    // Still shows Open run even when message snippet fetch failed.
    expect(root.querySelector('[data-job="job-s"]')?.textContent).toContain('Open run');

    // Next Refresh retries the failed snippet fetch and populates the reply line.
    ipc.getSessionMessages.mockResolvedValue({ data: [{ role: 'assistant', content: 'Recovered reply line.' }] });
    buttonByText(root, '↻ Refresh').click();
    await settle();
    await settle();
    expect(ipc.listJobRuns).toHaveBeenCalledTimes(3);
    expect(root.querySelector('[data-job="job-s"]')?.textContent).toContain('Recovered reply line.');
  });
});
