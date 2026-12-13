// @vitest-environment jsdom
/**
 * Right-click in the sidebar: the session row and the agent chips, through the shared menu.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmDialogState, settleConfirmDialog } from '../confirmDialog.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import type { AgentConfig, HostConfig, ProjectConfig, SessionSummary } from '../types';
import SessionSidebar from './SessionSidebar.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [{ id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' }];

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

const mounted: Array<Record<string, unknown>> = [];
const writeText = vi.fn(async (_text: string) => {});

function renderSidebar(props: Record<string, unknown> = {}) {
  const handlers = {
    onNewSession: vi.fn(),
    onAgentFilterChange: vi.fn(),
    onOpenSettings: vi.fn(),
    onDelete: vi.fn(async () => {}),
    onFork: vi.fn(async () => {}),
    onArchiveToggle: vi.fn(async () => {}),
    onPinToggle: vi.fn(async () => {}),
  };
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(SessionSidebar as never, {
      target,
      props: {
        hosts: HOSTS,
        agents: AGENTS,
        projects: PROJECTS,
        sessions: [session(), session({ id: 'session-2', title: 'Other session', agentId: 'agent-beta', agentName: 'Beta' })],
        errors: [],
        loading: false,
        selectedSessionKey: null,
        hostFilter: null,
        groupBy: 'project',
        orderBy: 'updated',
        orderDirection: 'desc',
        density: 'comfortable',
        projectOrder: [],
        collapsedGroups: [],
        onCollapsedGroupsChange: () => {},
        onSelectSession: () => {},
        onAddProject: () => {},
        onRefresh: () => {},
        onHostFilterChange: () => {},
        onDialsChange: () => {},
        onProjectOrderChange: () => {},
        onRename: async () => {},
        ...handlers,
        ...props,
      },
    } as never),
  );
  flushSync();
  return { root: target, ...handlers };
}

const menu = () => document.querySelector<HTMLElement>('[data-context-menu]');
const labels = () =>
  [...(menu()?.children ?? [])].map((el) =>
    el.getAttribute('role') === 'separator' ? '—' : el.querySelector('span')?.textContent?.trim(),
  );
const item = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[data-context-menu] [role="menuitem"]')].find(
    (el) => el.querySelector('span')?.textContent?.trim() === label,
  )!;
const chip = (root: ParentNode, id: string) => root.querySelector<HTMLButtonElement>(`[data-agent-chip="${id}"]`)!;
const rows = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-session-row]')];

function rightClick(target: Element) {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

function choose(label: string) {
  item(label).click();
  flushSync();
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetContextMenuForTest({ desktop: true });
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
});

afterEach(() => {
  settleConfirmDialog(false);
  for (const component of mounted.splice(0)) void unmount(component);
  _resetContextMenuForTest();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('agent chip', () => {
  it('offers a new session, the filter and the settings pages', () => {
    const { root, onNewSession, onOpenSettings } = renderSidebar();
    const event = rightClick(chip(root, 'agent-beta'));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute('aria-label')).toBe('Beta agent');
    expect(labels()).toEqual(['New session with Beta', 'Show only Beta', '—', 'Set default model…', 'Agent settings…']);

    choose('New session with Beta');
    expect(onNewSession).toHaveBeenCalledExactlyOnceWith({ agentId: 'agent-beta' });

    rightClick(chip(root, 'agent-beta'));
    choose('Set default model…');
    rightClick(chip(root, 'agent-beta'));
    choose('Agent settings…');
    expect(onOpenSettings.mock.calls).toEqual([['agent-settings'], ['agents']]);
  });

  it('filters the list to the agent and back', () => {
    const { root } = renderSidebar();
    rightClick(chip(root, 'agent-beta'));
    choose('Show only Beta');
    expect(chip(root, 'agent-beta').getAttribute('aria-pressed')).toBe('true');
    expect(rows(root).map((row) => row.textContent)).toEqual([expect.stringContaining('Other session')]);

    rightClick(chip(root, 'agent-beta'));
    expect(labels()[1]).toBe('Show all agents');
    choose('Show all agents');
    expect(chip(root, 'agent-beta').getAttribute('aria-pressed')).toBe('false');
    expect(rows(root)).toHaveLength(2);
  });

  it('has no settings items where Settings cannot be opened, and none on the All chip', () => {
    const { root } = renderSidebar({ onOpenSettings: null });
    rightClick(chip(root, 'agent-alpha'));
    expect(labels()).toEqual(['New session with Alpha', 'Show only Alpha']);

    const all = [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'All')!;
    const event = rightClick(all);
    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('session row', () => {
  it('shows the same menu from a right-click and from the actions button', () => {
    const { root } = renderSidebar();
    const expected = ['Pin', 'Rename', 'Fork session', 'Copy session link', 'Archive', '—', 'Delete'];
    rightClick(rows(root)[0]);
    expect(menu()!.getAttribute('aria-label')).toBe('Session actions');
    expect(labels()).toEqual(expected);

    rows(root)[1].querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-context-menu]')).toHaveLength(1);
    expect(labels()).toEqual(expected);
  });

  it('copies a link to the session and says so', async () => {
    const { root } = renderSidebar();
    rightClick(rows(root)[0]);
    choose('Copy session link');
    await tick();
    flushSync();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('iris://session/session-1?agent=agent-alpha&host=host-local');
    expect(root.querySelector('[data-order-notice]')?.textContent).toContain('Session link copied.');
  });

  it('asks before deleting and deletes only when confirmed', async () => {
    const { root, onDelete } = renderSidebar();
    rightClick(rows(root)[0]);
    expect(item('Delete').classList.contains('iris-context-danger')).toBe(true);
    choose('Delete');
    expect(menu()).toBeNull();
    expect(confirmDialogState.current?.options).toMatchObject({ title: 'Delete session?', destructive: true });
    expect(onDelete).not.toHaveBeenCalled();
    settleConfirmDialog(false);
    await tick();
    expect(onDelete).not.toHaveBeenCalled();

    rightClick(rows(root)[0]);
    choose('Delete');
    settleConfirmDialog(true);
    await tick();
    await tick();
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete.mock.calls[0]).toEqual([expect.objectContaining({ id: 'session-1' })]);
  });

  it('renames in place from the menu', async () => {
    const { root } = renderSidebar();
    rightClick(rows(root)[0]);
    choose('Rename');
    await tick();
    expect(root.querySelector('input[aria-label="Session title"]')).not.toBeNull();
  });

  it('leaves the rename field to the browser menu in the browser client', async () => {
    _resetContextMenuForTest({ desktop: false });
    const { root } = renderSidebar();
    rightClick(rows(root)[0]);
    choose('Rename');
    await tick();
    const event = rightClick(root.querySelector('input[aria-label="Session title"]')!);
    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(false);
  });
});
