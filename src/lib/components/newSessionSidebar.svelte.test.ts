// @vitest-environment jsdom
/**
 * The sidebar's ways of starting a session: a click starts one for what was clicked, and the
 * dialog is only asked for through Shift+click or "New session with options".
 */
import { flushSync, mount, unmount } from 'svelte';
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
  const onNewSession = vi.fn();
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
        onNewSession,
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
  return { root: target, onNewSession };
}

const button = (root: ParentNode, label: string) =>
  root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const menuItems = () =>
  [...(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].map((el) => el.textContent?.trim());

function click(el: Element, init: MouseEventInit = {}) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  flushSync();
}

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('new session from a project header', () => {
  it('starts a session for that project on a plain click', () => {
    const { root, onNewSession } = renderSidebar();
    click(button(root, 'New session in Demo App'));
    expect(onNewSession).toHaveBeenCalledTimes(1);
    const [trigger, opts] = onNewSession.mock.calls[0];
    expect(trigger).toMatchObject({ projectPath: '/workspace/demo-app', projectName: 'Demo App' });
    expect(trigger.agentId).toBeUndefined();
    expect(opts).toEqual({ withOptions: false });
    expect(menu()).toBeNull();
  });

  it('works for a configured project that has no sessions yet', () => {
    const { root, onNewSession } = renderSidebar();
    click(button(root, 'New session in Docs Site'));
    expect(onNewSession.mock.calls[0][0]).toMatchObject({ projectPath: '/workspace/docs-site' });
  });

  it('asks for the dialog on Shift+click', () => {
    const { root, onNewSession } = renderSidebar();
    click(button(root, 'New session in Demo App'), { shiftKey: true });
    expect(onNewSession.mock.calls[0][1]).toEqual({ withOptions: true });
  });

  it('offers both ways in the context menu of the header', () => {
    const { root, onNewSession } = renderSidebar();
    const header = button(root, 'New session in Demo App').closest('[role="presentation"]')!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60 }),
    );
    flushSync();
    expect(menu()?.getAttribute('aria-label')).toBe('New session in Demo App');
    expect(menuItems()).toEqual(['New session', 'New session with options…']);

    click(menu()!.querySelectorAll('[role="menuitem"]')[1]);
    expect(menu()).toBeNull();
    expect(onNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: '/workspace/demo-app' }),
      { withOptions: true },
    );
  });

  it('starts at once from the first menu item', () => {
    const { root, onNewSession } = renderSidebar();
    const header = button(root, 'New session in Demo App').closest('[role="presentation"]')!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 60 }),
    );
    flushSync();
    click(menu()!.querySelectorAll('[role="menuitem"]')[0]);
    expect(onNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: '/workspace/demo-app' }),
      { withOptions: false },
    );
  });

  it('marks a session started from the group without a project as having none', () => {
    const { root, onNewSession } = renderSidebar();
    click(button(root, 'New session in Unassigned'));
    const trigger = onNewSession.mock.calls[0][0];
    expect(trigger.noProject).toBe(true);
    expect(trigger.projectPath).toBeUndefined();
  });
});

describe('the New button', () => {
  const newButton = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '+ New')!;

  it('starts a session with no project of its own, and asks for the dialog on Shift+click', () => {
    const { root, onNewSession } = renderSidebar();
    click(newButton(root));
    expect(onNewSession).toHaveBeenLastCalledWith({ preferredAgentId: undefined }, { withOptions: false });
    click(newButton(root), { shiftKey: true });
    expect(onNewSession).toHaveBeenLastCalledWith({ preferredAgentId: undefined }, { withOptions: true });
  });

  it('lists both ways, with their shortcuts, in its menu', () => {
    const { root, onNewSession } = renderSidebar();
    const arrow = button(root, 'More ways to start a session');
    expect(arrow.getAttribute('aria-expanded')).toBe('false');
    click(arrow);
    expect(arrow.getAttribute('aria-expanded')).toBe('true');
    expect(menu()?.textContent).toContain('Ctrl+N');
    expect(menu()?.textContent).toContain('Ctrl+Shift+N');

    click(menu()!.querySelectorAll('[role="menuitem"]')[1]);
    expect(onNewSession).toHaveBeenCalledWith({ preferredAgentId: undefined }, { withOptions: true });
    expect(menu()).toBeNull();
  });

  it('closes its menu on a click elsewhere without starting anything', () => {
    const { root, onNewSession } = renderSidebar();
    click(button(root, 'More ways to start a session'));
    expect(menu()).not.toBeNull();
    click(document.body);
    expect(menu()).toBeNull();
    expect(onNewSession).not.toHaveBeenCalled();
  });
});
