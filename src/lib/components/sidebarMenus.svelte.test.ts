// @vitest-environment jsdom
/**
 * Right-click in the sidebar: the session row and the agent chips, through the shared menu.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmDialogState, settleConfirmDialog } from '../confirmDialog.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import type { AgentConfig, HiddenProject, HostConfig, ProjectConfig, SessionSummary } from '../types';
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

  it('opens that specific agent on Models or Details when onOpenAgentSettings is provided', () => {
    const onOpenAgentSettings = vi.fn();
    const { root } = renderSidebar({ onOpenAgentSettings } as never);
    rightClick(chip(root, 'agent-beta'));
    choose('Set default model…');
    rightClick(chip(root, 'agent-beta'));
    choose('Agent settings…');
    expect(onOpenAgentSettings.mock.calls).toEqual([
      ['agent-beta', 'models'],
      ['agent-beta', 'details'],
    ]);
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

describe('project header', () => {
  const header = (root: ParentNode, key: string) =>
    root.querySelector<HTMLElement>(`[data-group-header="${key}"]`) ??
    [...root.querySelectorAll<HTMLElement>('[data-group-header]')].find((el) => el.textContent?.includes(key))!;
  const projectHandlers = () => ({
    onRenameProject: vi.fn(async () => {}),
    onChangeProjectFolder: vi.fn(),
    onOpenProjectInFiles: vi.fn(),
    onRemoveProject: vi.fn(async () => {}),
    onHideProjects: vi.fn(async (_folders: HiddenProject[]) => {}),
  });
  /** A session in a folder that is no configured project. */
  const loose = (overrides: Partial<SessionSummary> = {}) =>
    session({ id: 'session-notes', title: 'Notes session', projectName: 'notes', cwd: '/work/notes', ...overrides });
  const headings = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLElement>('[data-group-header]')].map((el) => el.dataset.groupHeader);
  const twoGroups = () => [
    session(),
    session({ id: 'session-2', title: 'Loose session', projectName: undefined, cwd: null }),
  ];

  it('offers the project its actions, with Remove project last and marked destructive', () => {
    const { root } = renderSidebar({ ...projectHandlers(), sessions: twoGroups() });
    const event = rightClick(header(root, 'Demo App'));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute('aria-label')).toBe('Demo App actions');
    expect(labels()).toEqual([
      'New session here',
      '—',
      'Rename',
      'Change folder…',
      'Open folder in Files',
      '—',
      'Collapse others',
      '—',
      'Remove project',
    ]);
    expect(item('Remove project').classList.contains('iris-context-danger')).toBe(true);
  });

  it('starts a session in the project, opens its folder and its settings', () => {
    const handlers = projectHandlers();
    const { root, onNewSession } = renderSidebar({ ...handlers, sessions: twoGroups() });
    rightClick(header(root, 'Demo App'));
    choose('New session here');
    expect(onNewSession).toHaveBeenCalledTimes(1);

    rightClick(header(root, 'Demo App'));
    choose('Open folder in Files');
    expect(handlers.onOpenProjectInFiles).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'demo-app' }));

    rightClick(header(root, 'Demo App'));
    choose('Change folder…');
    expect(handlers.onChangeProjectFolder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'demo-app' }));
  });

  it('shows Open folder in Files off, with the reason, while the Files tab has no session', () => {
    const handlers = projectHandlers();
    const { root } = renderSidebar({
      ...handlers,
      projectFilesBlocked: 'Open a session to browse files in the Files tab',
    });
    rightClick(header(root, 'Demo App'));
    expect(item('Open folder in Files').getAttribute('aria-disabled')).toBe('true');
    expect(item('Open folder in Files').title).toBe('Open a session to browse files in the Files tab');
  });

  it('gives an inferred group the items that apply, with Remove from sidebar last', () => {
    const { root } = renderSidebar({ ...projectHandlers(), sessions: [session(), loose()] });
    rightClick(header(root, 'notes'));
    expect(labels()).toEqual(['New session here', '—', 'Collapse others', '—', 'Remove from sidebar']);
    expect(item('Remove from sidebar').classList.contains('iris-context-danger')).toBe(true);
  });

  it('does not offer to remove Unassigned, or an agent heading', () => {
    const first = renderSidebar({ ...projectHandlers(), sessions: twoGroups() });
    rightClick(header(first.root, 'unassigned'));
    expect(labels()).toEqual(['New session here', '—', 'Collapse others']);

    _resetContextMenuForTest({ desktop: true });
    const byAgent = renderSidebar({ ...projectHandlers(), sessions: [loose()], groupBy: 'agent' });
    rightClick(byAgent.root.querySelector('[data-group-header]')!);
    expect(labels()).toEqual(['New session here']);
  });

  it.each(['updated', 'status', 'none'])('has no heading menu when grouped by %s', (groupBy) => {
    const { root } = renderSidebar({ ...projectHandlers(), sessions: [loose()], groupBy });
    expect(root.querySelector('[data-group-header]')).toBeNull();
  });

  it('asks before hiding an inferred group, and hides each folder on its own host', async () => {
    const handlers = projectHandlers();
    const { root } = renderSidebar({
      ...handlers,
      sessions: [
        loose(),
        loose({ id: 'session-sub', cwd: '/work/notes/sub', gitRepoRoot: '/work/notes' }),
        loose({ id: 'session-far', hostId: 'host-remote', cwd: '/srv/notes' }),
      ],
    });
    rightClick(header(root, 'notes'));
    choose('Remove from sidebar');
    const options = confirmDialogState.current!.options;
    expect(options).toMatchObject({ title: 'Remove from sidebar?', confirmLabel: 'Remove', destructive: true });
    expect(options.detail).toContain('/work/notes, /srv/notes');
    expect(options.detail).toContain('sessions are kept');
    expect(options.detail).toContain('Settings → Agents & projects');
    settleConfirmDialog(false);
    await tick();
    expect(handlers.onHideProjects).not.toHaveBeenCalled();

    rightClick(header(root, 'notes'));
    choose('Remove from sidebar');
    settleConfirmDialog(true);
    await tick();
    await tick();
    expect(handlers.onHideProjects).toHaveBeenCalledExactlyOnceWith([
      { name: 'notes', path: '/work/notes', hostId: 'host-local' },
      { name: 'notes', path: '/srv/notes', hostId: 'host-remote' },
    ]);
  });

  it('lists a removed project no more, and still finds its sessions elsewhere', () => {
    // What the sidebar is given after "Remove project": the sessions carry their folder's name.
    const removed = {
      ...projectHandlers(),
      projects: [],
      hiddenProjects: [{ name: 'Demo App', path: '/workspace/demo-app', hiddenAt: 5 }],
      sessions: [
        session({ projectName: 'demo-app' }),
        session({ id: 'session-web', title: 'Web session', projectName: 'web', cwd: '/workspace/demo-app/web' }),
        session({ id: 'session-pin', title: 'Pinned session', projectName: 'demo-app', pinned: true }),
      ],
    };
    const { root } = renderSidebar(removed);
    expect(headings(root)).toEqual([]);
    expect(rows(root).map((row) => row.textContent)).toEqual([expect.stringContaining('Pinned session')]);
    expect(root.textContent).toContain('These projects are hidden.');

    const search = root.querySelector<HTMLInputElement>('input[aria-label="Search sessions"]')!;
    search.value = 'web session';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(rows(root).map((row) => row.textContent)).toEqual([expect.stringContaining('Web session')]);

    const byAgent = renderSidebar({ ...removed, groupBy: 'agent' });
    expect(rows(byAgent.root)).toHaveLength(3);
    // Without the entry the headings are back: this is what removing a project used to leave.
    expect(headings(renderSidebar({ ...removed, hiddenProjects: [] }).root)).toEqual(['demo-app', 'web']);
  });

  it('has no project items where the app cannot change projects', () => {
    const { root } = renderSidebar();
    rightClick(header(root, 'Demo App'));
    expect(labels()).toEqual(['New session here']);
  });

  it('collapses every other group and leaves this one open', () => {
    const onCollapsedGroupsChange = vi.fn();
    const { root } = renderSidebar({ ...projectHandlers(), sessions: twoGroups(), onCollapsedGroupsChange });
    rightClick(header(root, 'Demo App'));
    choose('Collapse others');
    expect(onCollapsedGroupsChange).toHaveBeenCalledTimes(1);
    const collapsed = onCollapsedGroupsChange.mock.calls[0][0] as string[];
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).not.toContain('demo app');
  });

  it('renames in place and saves on Enter', async () => {
    const handlers = projectHandlers();
    const { root } = renderSidebar(handlers);
    rightClick(header(root, 'Demo App'));
    choose('Rename');
    await tick();
    const field = root.querySelector<HTMLInputElement>('[data-project-rename]')!;
    expect(field.value).toBe('Demo App');
    field.value = 'Demo Site';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    expect(handlers.onRenameProject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'demo-app' }),
      'Demo Site',
    );
    flushSync();
    expect(root.querySelector('[data-project-rename]')).toBeNull();
  });

  it('keeps the name when the rename is cancelled with Escape', async () => {
    const handlers = projectHandlers();
    const { root } = renderSidebar(handlers);
    rightClick(header(root, 'Demo App'));
    choose('Rename');
    await tick();
    const field = root.querySelector<HTMLInputElement>('[data-project-rename]')!;
    field.value = 'Something else';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    flushSync();
    expect(handlers.onRenameProject).not.toHaveBeenCalled();
    expect(root.querySelector('[data-project-rename]')).toBeNull();
  });

  it('asks before removing a project and removes it only when confirmed', async () => {
    const handlers = projectHandlers();
    const { root } = renderSidebar(handlers);
    rightClick(header(root, 'Demo App'));
    choose('Remove project');
    expect(menu()).toBeNull();
    expect(confirmDialogState.current?.options).toMatchObject({
      title: 'Remove project?',
      confirmLabel: 'Remove',
      destructive: true,
    });
    expect(confirmDialogState.current?.options.detail).toContain('Its folder and its sessions are kept.');
    settleConfirmDialog(false);
    await tick();
    expect(handlers.onRemoveProject).not.toHaveBeenCalled();

    rightClick(header(root, 'Demo App'));
    choose('Remove project');
    settleConfirmDialog(true);
    await tick();
    await tick();
    expect(handlers.onRemoveProject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'demo-app' }),
      [],
    );
  });

  it('removes a project together with a same-name folder listed under its heading', async () => {
    const handlers = projectHandlers();
    const { root } = renderSidebar({
      ...handlers,
      sessions: [session(), session({ id: 'session-copy', cwd: '/srv/demo app', projectName: 'demo app' })],
    });
    rightClick(header(root, 'demo app'));
    choose('Remove project');
    expect(confirmDialogState.current?.options.detail).toContain('/srv/demo app');
    settleConfirmDialog(true);
    await tick();
    await tick();
    expect(handlers.onRemoveProject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'demo-app' }), [
      { name: expect.any(String), path: '/srv/demo app', hostId: 'host-local' },
    ]);
  });
});
