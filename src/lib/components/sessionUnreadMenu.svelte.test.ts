// @vitest-environment jsdom
/**
 * "Mark as unread" / "Mark as read" in the session actions menu, and the marker a group
 * header shows while unread sessions inside it are not listed.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, HostConfig, ProjectConfig, SessionSummary } from '../types';
import SessionSidebar from './SessionSidebar.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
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

const mounted: Array<Record<string, unknown>> = [];

function renderSidebar(props: Record<string, unknown> = {}) {
  const onUnreadToggle = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(SessionSidebar as never, {
      target,
      props: {
        hosts: HOSTS,
        agents: AGENTS,
        projects: PROJECTS,
        sessions: [
          session(),
          session({ id: 'session-2', title: 'Loose notes', projectName: 'Unassigned', cwd: null }),
        ],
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
        onNewSession: () => {},
        onUnreadToggle,
        onAddProject: () => {},
        onRefresh: () => {},
        onHostFilterChange: () => {},
        onDialsChange: () => {},
        onProjectOrderChange: () => {},
        onPinToggle: async () => {},
        onRename: async () => {},
        onFork: async () => {},
        onArchiveToggle: async () => {},
        onDelete: async () => {},
        ...props,
      },
    } as never),
  );
  flushSync();
  return { root: target, onUnreadToggle };
}

const button = (root: ParentNode, label: string) =>
  root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const menuItems = () =>
  [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].map((el) =>
    el.querySelector('span')?.textContent?.trim(),
  );

function click(el: Element, init: MouseEventInit = {}) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  flushSync();
}

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

const rowOf = (root: ParentNode, title: string) =>
  [...root.querySelectorAll<HTMLElement>('[role="presentation"]')].find((el) =>
    el.textContent?.includes(title),
  )!;

function openMenu(root: ParentNode, title: string) {
  rowOf(root, title).dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
  );
  flushSync();
}

const item = (label: string) =>
  [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])].find(
    (el) => el.querySelector('span')?.textContent?.trim() === label,
  );

describe('mark as unread in the session menu', () => {
  it('sits right after Pin and reports the session', () => {
    const { root, onUnreadToggle } = renderSidebar();
    openMenu(root, 'Demo session');
    expect(menuItems().slice(0, 3)).toEqual(['Pin', 'Mark as unread', 'Rename']);

    click(item('Mark as unread')!);
    expect(onUnreadToggle).toHaveBeenCalledTimes(1);
    expect(onUnreadToggle.mock.calls[0][0]).toMatchObject({ id: 'session-1' });
    expect(menu()).toBeNull();
  });

  it('reads Mark as read for an unread session', () => {
    const { root, onUnreadToggle } = renderSidebar({
      sessions: [session({ unread: true })],
    });
    openMenu(root, 'Demo session');
    expect(item('Mark as unread')).toBeUndefined();
    click(item('Mark as read')!);
    expect(onUnreadToggle.mock.calls[0][0]).toMatchObject({ id: 'session-1', unread: true });
  });

  it('is left out for a new session that has no message yet', () => {
    const { root } = renderSidebar({ sessions: [session({ localOnly: true })] });
    openMenu(root, 'Demo session');
    expect(menuItems()).toContain('Pin');
    expect(menuItems()).not.toContain('Mark as unread');
  });

  it('is reachable and operable from the keyboard', async () => {
    const { root, onUnreadToggle } = renderSidebar();
    const actions = rowOf(root, 'Demo session').querySelector<HTMLButtonElement>(
      'button[aria-label="Session actions"]',
    )!;
    actions.focus();
    // A click with `detail` 0 is what Enter or Space on the button produces.
    click(actions, { detail: 0 });
    await tick();
    await tick();
    expect(document.activeElement?.querySelector('span')?.textContent?.trim()).toBe('Pin');

    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const focused = document.activeElement as HTMLButtonElement;
    expect(focused.querySelector('span')?.textContent?.trim()).toBe('Mark as unread');
    expect(focused.tagName).toBe('BUTTON');
    expect(focused.disabled).toBe(false);

    focused.click();
    flushSync();
    expect(onUnreadToggle).toHaveBeenCalledTimes(1);
    // Focus goes back to the row's button instead of being dropped.
    expect(document.activeElement).toBe(actions);
  });
});

describe('unread marker on a group header', () => {
  const marker = (root: ParentNode, label: string) =>
    root.querySelector(`[data-reorder-toggle="${label}"] [data-unread-marker]`);
  const unreadSessions = [
    session({ unread: true }),
    session({ id: 'session-2', title: 'Loose notes', projectName: 'Unassigned', cwd: null }),
  ];

  it('shows while the group is collapsed and holds an unread session', () => {
    const { root } = renderSidebar({
      sessions: unreadSessions,
      collapsedGroups: ['project:demo app', 'project:unassigned'],
    });
    expect(marker(root, 'demo app')).not.toBeNull();
    expect(marker(root, 'unassigned')).toBeNull();
    expect(root.querySelector('[data-reorder-toggle="demo app"]')?.getAttribute('aria-label')).toContain(
      'unread sessions inside',
    );
  });

  it('is absent while the unread session is listed', () => {
    const { root } = renderSidebar({ sessions: unreadSessions });
    expect(marker(root, 'demo app')).toBeNull();
  });
});

describe('sessions that need the user in a group', () => {
  // Newest first: four plain sessions, then the older ones under test, then plain ones again.
  const plain = (n: number) => session({ id: `plain-${n}`, title: `Plain ${n}`, updatedAt: 1_700_000_000 - n * 60 });
  const waiting = session({ id: 'waiting', title: 'Waiting', status: 'needs_approval', updatedAt: 1_699_990_000 });
  const question = session({
    id: 'question',
    title: 'Question',
    status: 'needs_approval',
    awaiting: 'answer',
    updatedAt: 1_699_980_000,
  });
  const failed = session({ id: 'failed', title: 'Failed', status: 'error', updatedAt: 1_699_970_000 });
  const unread = session({ id: 'unread', title: 'Unread', unread: true, updatedAt: 1_699_960_000 });
  const oldest = session({ id: 'oldest', title: 'Oldest', updatedAt: 1_699_950_000 });
  const four = [plain(1), plain(2), plain(3), plain(4)];

  const titles = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLElement>('[data-session-row] button span.block.truncate')].map((el) =>
      el.textContent?.trim(),
    );
  const header = (root: ParentNode, key: string) =>
    root.querySelector<HTMLElement>(`[data-group-header="${key}"]`)!;
  const diamond = (root: ParentNode, key: string) =>
    header(root, key).querySelector('[data-needs-user-marker] [data-symbol="approval"]');
  const dot = (root: ParentNode, key: string) => header(root, key).querySelector('[data-unread-marker]');

  for (const [groupBy, key] of [
    ['project', 'demo app'],
    ['agent', 'host-local:agent-alpha'],
  ] as const) {
    it(`lists them behind four newer sessions, grouped by ${groupBy}`, () => {
      const { root } = renderSidebar({
        groupBy,
        sessions: [...four, waiting, question, failed, unread, oldest],
      });
      expect(titles(root)).toEqual(['Plain 1', 'Plain 2', 'Plain 3', 'Waiting', 'Question', 'Failed', 'Unread']);
      expect(root.textContent).toContain('Show all 9 sessions');
      expect(diamond(root, key)).toBeNull();
      expect(dot(root, key)).toBeNull();
    });

    it(`shows the diamond and the dot on a closed heading, grouped by ${groupBy}`, () => {
      const render = (sessions: SessionSummary[]) =>
        renderSidebar({ groupBy, sessions, collapsedGroups: [`${groupBy}:${key}`] }).root;

      const both = render([...four, waiting, unread]);
      expect(titles(both)).toEqual([]);
      expect(diamond(both, key)).not.toBeNull();
      expect(dot(both, key)).not.toBeNull();
      const label = header(both, key).querySelector('[data-reorder-toggle]')?.getAttribute('aria-label');
      expect(label).toContain('waiting or failed sessions inside, unread sessions inside');

      for (const one of [waiting, question, failed]) {
        const root = render([...four, one]);
        expect(diamond(root, key)).not.toBeNull();
        expect(dot(root, key)).toBeNull();
      }
      const onlyUnread = render([...four, unread]);
      expect(diamond(onlyUnread, key)).toBeNull();
      expect(dot(onlyUnread, key)).not.toBeNull();
      const calm = render(four);
      expect(diamond(calm, key)).toBeNull();
      expect(dot(calm, key)).toBeNull();
    });
  }

  it('counts an approval of a reply this window does not receive', () => {
    const props = {
      sessions: [...four, oldest],
      hasExternalApproval: (s: SessionSummary) => s.id === 'oldest',
    };
    expect(titles(renderSidebar(props).root)).toContain('Oldest');
    const closed = renderSidebar({ ...props, collapsedGroups: ['project:demo app'] }).root;
    expect(diamond(closed, 'demo app')).not.toBeNull();
  });

  it('keeps the open session listed once it is read or answered', () => {
    const { root } = renderSidebar({
      sessions: [...four, { ...unread, unread: false }, oldest],
      selectedSessionKey: 'agent-alpha:unread',
    });
    expect(titles(root)).toEqual(['Plain 1', 'Plain 2', 'Plain 3', 'Unread']);
  });

  it('offers "Show fewer" only when that would hide something', () => {
    const { root } = renderSidebar({ sessions: [...four, waiting] });
    const toggle = (text: string) =>
      [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);
    click(toggle('Show all 5 sessions')!);
    expect(titles(root)).toHaveLength(5);
    click(toggle('Show fewer')!);
    expect(titles(root)).toHaveLength(4);

    const all = renderSidebar({ sessions: [plain(1), plain(2), plain(3), waiting] }).root;
    expect(titles(all)).toHaveLength(4);
    expect(all.textContent).not.toContain('Show all');
    expect(all.textContent).not.toContain('Show fewer');
  });
});
