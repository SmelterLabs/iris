// @vitest-environment jsdom
/**
 * The in-app confirmation dialog: the `confirmDialog()` helper with its host mounted for
 * real, and the two places that ask before deleting (a session, a scheduled job).
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SUBJECT_MAX_LENGTH,
  confirmDialog,
  quoteSubject,
  settleConfirmDialog,
} from '../confirmDialog.svelte';
import type { AgentConfig, HostConfig, JobRecord, SessionSummary } from '../types';
import ConfirmDialogHost from './ConfirmDialogHost.svelte';
import CronsWorkspace from './CronsWorkspace.svelte';
import { chooseMenuItem } from '../contextMenus/menuTestKit';
import SessionSidebar from './SessionSidebar.svelte';

const ipc = vi.hoisted(() => ({
  listAllJobs: vi.fn(),
  listenCronChanged: vi.fn().mockResolvedValue(() => {}),
  deleteJob: vi.fn(),
  createJob: vi.fn(),
  patchJob: vi.fn(),
  pauseJob: vi.fn(),
  resumeJob: vi.fn(),
  runJobNow: vi.fn(),
}));
vi.mock('../ipc', () => ipc);

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
];

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: 'Demo session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 2,
    ...overrides,
  };
}

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id: 'job-1',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    name: 'Nightly report',
    prompt: 'Summarize the day.',
    scheduleDisplay: '0 9 * * *',
    schedule: { expr: '0 9 * * *' },
    enabled: true,
    state: 'scheduled',
    model: null,
    provider: null,
    nextRunAt: null,
    lastRunAt: null,
    pausedReason: null,
    ...overrides,
  };
}

const mounted: Array<Record<string, unknown>> = [];

function render(component: unknown, props: Record<string, unknown> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(component as never, { target, props } as never));
  flushSync();
  return target;
}

/** Let pending promises and Svelte updates finish. */
async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const cancelButton = () => document.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!;
const acceptButton = () => document.querySelector<HTMLButtonElement>('[data-confirm-accept]')!;
const backdrop = () => document.querySelector<HTMLElement>('[data-confirm-backdrop]')!;

function press(key: string, init: KeyboardEventInit = {}) {
  const target = document.activeElement ?? document.body;
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim().startsWith(text),
  );
  if (!found) throw new Error(`No button starting with "${text}"`);
  return found;
}

/** Ask with the host mounted, and track the answer. */
async function ask(options: Partial<Parameters<typeof confirmDialog>[0]> = {}) {
  const result: { value: boolean | null } = { value: null };
  void confirmDialog({
    title: 'Delete item?',
    message: '“Demo item” will be deleted.',
    detail: 'This cannot be undone.',
    confirmLabel: 'Delete',
    destructive: true,
    ...options,
  }).then((answer) => {
    result.value = answer;
  });
  await settle();
  return result;
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.listAllJobs.mockResolvedValue({ jobs: [job()], errors: [] });
  ipc.deleteJob.mockResolvedValue(undefined);
});

afterEach(async () => {
  settleConfirmDialog(false);
  await settle();
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('confirmDialog', () => {
  beforeEach(() => {
    render(ConfirmDialogHost);
  });

  it('shows the title, the message, the consequence and action-named buttons', async () => {
    expect(dialog()).toBeNull();
    await ask();

    const el = dialog()!;
    expect(el.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(el.getAttribute('aria-labelledby')!)!.textContent).toBe('Delete item?');
    const body = document.getElementById(el.getAttribute('aria-describedby')!)!.textContent!;
    expect(body).toContain('“Demo item” will be deleted.');
    expect(body).toContain('This cannot be undone.');
    expect(cancelButton().textContent!.trim()).toBe('Cancel');
    expect(acceptButton().textContent!.trim()).toBe('Delete');
    expect(acceptButton().className).toContain('iris-btn-danger');
  });

  it('resolves true when the action is confirmed', async () => {
    const result = await ask();
    acceptButton().click();
    await settle();
    expect(result.value).toBe(true);
    expect(dialog()).toBeNull();
  });

  it('resolves false on Cancel', async () => {
    const result = await ask();
    cancelButton().click();
    await settle();
    expect(result.value).toBe(false);
    expect(dialog()).toBeNull();
  });

  it('resolves false on Escape, without the key reaching the app underneath', async () => {
    const seenByApp = vi.fn();
    window.addEventListener('keydown', seenByApp);
    const result = await ask();
    const event = press('Escape');
    await settle();
    window.removeEventListener('keydown', seenByApp);

    expect(result.value).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(seenByApp).not.toHaveBeenCalled();
  });

  it('resolves false on a backdrop click, but not on a click inside the dialog', async () => {
    const result = await ask();
    dialog()!.click();
    await settle();
    expect(result.value).toBeNull();

    backdrop().click();
    await settle();
    expect(result.value).toBe(false);
  });

  it('starts on Cancel for a destructive action and on the action otherwise', async () => {
    await ask({ destructive: true });
    expect(document.activeElement).toBe(cancelButton());
    settleConfirmDialog(false);
    await settle();

    await ask({ destructive: false, confirmLabel: 'Restart' });
    expect(document.activeElement).toBe(acceptButton());
    expect(acceptButton().className).toContain('iris-btn-primary');
  });

  it('keeps Tab and Shift+Tab inside the dialog', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    await ask();

    press('Tab');
    expect(document.activeElement).toBe(acceptButton());
    press('Tab');
    expect(document.activeElement).toBe(cancelButton());
    press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(acceptButton());

    outside.focus();
    expect(dialog()!.contains(document.activeElement)).toBe(true);
  });

  it('returns focus to the element that had it', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    await ask();
    expect(document.activeElement).not.toBe(opener);
    press('Escape');
    await settle();
    expect(document.activeElement).toBe(opener);
  });

  it('returns focus to the given element when one is named', async () => {
    const opener = document.createElement('button');
    const elsewhere = document.createElement('button');
    document.body.append(opener, elsewhere);
    elsewhere.focus();

    await ask({ returnFocus: opener });
    cancelButton().click();
    await settle();
    expect(document.activeElement).toBe(opener);
  });

  it('shows one dialog at a time: a new request cancels the one on screen', async () => {
    const first = await ask({ title: 'Delete first?' });
    const second = await ask({ title: 'Delete second?' });

    expect(first.value).toBe(false);
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(dialog()!.textContent).toContain('Delete second?');

    acceptButton().click();
    await settle();
    expect(second.value).toBe(true);
  });
});

describe('quoteSubject', () => {
  it('quotes a name and collapses whitespace', () => {
    expect(quoteSubject('  Demo \n session ', 'This session')).toBe('“Demo session”');
  });

  it('uses the fallback for an empty name', () => {
    expect(quoteSubject('   ', 'This session')).toBe('This session');
    expect(quoteSubject(null, 'This job')).toBe('This job');
  });

  it('cuts a very long name with an ellipsis', () => {
    const quoted = quoteSubject('x'.repeat(500), 'This session');
    expect(quoted).toBe(`“${'x'.repeat(SUBJECT_MAX_LENGTH)}…”`);
  });
});

describe('deleting a session from the sidebar', () => {
  function renderSidebar(target: SessionSummary) {
    const onDelete = vi.fn(async () => {});
    render(ConfirmDialogHost);
    const root = render(SessionSidebar, {
      hosts: HOSTS,
      agents: AGENTS,
      projects: [],
      sessions: [target],
      errors: [],
      loading: false,
      selectedSessionKey: null,
      hostFilter: null,
      groupBy: 'none',
      orderBy: 'updated',
      orderDirection: 'desc',
      density: 'comfortable',
      projectOrder: [],
      collapsedGroups: [],
      onCollapsedGroupsChange: () => {},
      onSelectSession: () => {},
      onNewSession: () => {},
      onAddProject: async () => {},
      onRefresh: () => {},
      onHostFilterChange: () => {},
      onDialsChange: () => {},
      onProjectOrderChange: () => {},
      onPinToggle: async () => {},
      onRename: async () => {},
      onFork: async () => {},
      onArchiveToggle: async () => {},
      onDelete,
    });
    return { root, onDelete };
  }

  const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Session actions"]');

  async function chooseDelete(root: HTMLElement) {
    const actions = root.querySelector<HTMLButtonElement>('button[aria-label="Session actions"]')!;
    actions.focus();
    actions.click();
    await settle();
    buttonByText(menu()!, 'Delete').click();
    await settle();
    return actions;
  }

  it('closes the menu, names the session and deletes only after Delete', async () => {
    const target = session({ title: 'Demo session' });
    const { root, onDelete } = renderSidebar(target);
    await chooseDelete(root);

    expect(menu()).toBeNull();
    expect(dialog()!.textContent).toContain('Delete session?');
    expect(dialog()!.textContent).toContain('“Demo session” will be deleted from Alpha.');
    expect(dialog()!.textContent).toContain('This cannot be undone.');
    expect(document.activeElement).toBe(cancelButton());
    expect(onDelete).not.toHaveBeenCalled();

    acceptButton().click();
    await settle();
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith(target);
    expect(dialog()).toBeNull();
  });

  it('deletes nothing when cancelled, and returns focus to the actions button', async () => {
    const { root, onDelete } = renderSidebar(session());
    const actions = await chooseDelete(root);

    press('Escape');
    await settle();
    expect(dialog()).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(actions);

    await chooseDelete(root);
    backdrop().click();
    await settle();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('cuts a very long session title', async () => {
    const { root } = renderSidebar(session({ title: 'long title '.repeat(80) }));
    await chooseDelete(root);
    const message = dialog()!.querySelector('p')!.textContent!;
    expect(message).toContain('…”');
    expect(message.length).toBeLessThan(SUBJECT_MAX_LENGTH + 60);
  });
});

describe('deleting a scheduled job', () => {
  async function renderCrons() {
    render(ConfirmDialogHost);
    const root = render(CronsWorkspace, { hosts: HOSTS, agents: AGENTS });
    await settle();
    return root;
  }

  async function chooseDelete(root: HTMLElement) {
    const actions = root.querySelector<HTMLButtonElement>('button[aria-label^="More actions"]')!;
    actions.focus();
    actions.click();
    await settle();
    chooseMenuItem('delete');
    await settle();
  }

  it('names the job and deletes only after Delete', async () => {
    const root = await renderCrons();
    await chooseDelete(root);

    expect(dialog()!.textContent).toContain('Delete scheduled job?');
    expect(dialog()!.textContent).toContain('“Nightly report” will be deleted from Alpha and will no longer run.');
    expect(document.activeElement).toBe(cancelButton());
    expect(ipc.deleteJob).not.toHaveBeenCalled();

    acceptButton().click();
    await settle();
    expect(ipc.deleteJob).toHaveBeenCalledTimes(1);
    expect(ipc.deleteJob).toHaveBeenCalledWith('agent-alpha', 'job-1');
  });

  it('deletes nothing when cancelled', async () => {
    const root = await renderCrons();
    await chooseDelete(root);
    cancelButton().click();
    await settle();

    await chooseDelete(root);
    press('Escape');
    await settle();

    expect(dialog()).toBeNull();
    expect(ipc.deleteJob).not.toHaveBeenCalled();
  });
});
