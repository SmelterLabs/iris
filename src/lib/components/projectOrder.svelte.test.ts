// @vitest-environment jsdom
/**
 * Project order in the sidebar: the Manual / Most recent first choice of the view menu,
 * moving a project in either mode, and the list holding still while it is in use.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, HostConfig, ProjectConfig, SessionSummary } from '../types';
import SessionSidebar from './SessionSidebar.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [];
const NOW = 1_700_500_000;

function session(id: string, projectName: string, updatedAt: number, agentId = 'agent-alpha'): SessionSummary {
  return {
    id,
    title: `${projectName} work`,
    preview: '',
    hostId: 'host-local',
    agentId,
    agentName: agentId === 'agent-alpha' ? 'Alpha' : 'Beta',
    agentColor: '#6366f1',
    projectName,
    cwd: `/workspace/${projectName.toLowerCase().replace(' ', '-')}`,
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: updatedAt - 100,
    updatedAt,
    messageCount: 2,
  };
}

/** Most recent first: Demo App, Docs Site, Api Server. */
const SESSIONS = [
  session('s-demo', 'Demo App', NOW - 10),
  session('s-docs', 'Docs Site', NOW - 20, 'agent-beta'),
  session('s-api', 'Api Server', NOW - 30),
];

const mounted: Array<Record<string, unknown>> = [];

function renderSidebar(overrides: Record<string, unknown> = {}) {
  const onProjectOrderChange = vi.fn();
  const props = $state<Record<string, unknown>>({
    hosts: HOSTS,
    agents: AGENTS,
    projects: PROJECTS,
    sessions: SESSIONS,
    errors: [],
    loading: false,
    selectedSessionKey: null,
    hostFilter: null,
    groupBy: 'project',
    orderBy: 'updated',
    orderDirection: 'desc',
    density: 'comfortable',
    projectOrder: [],
    projectOrderMode: 'recent',
    collapsedGroups: [],
    onCollapsedGroupsChange: () => {},
    onSelectSession: () => {},
    onNewSession: () => {},
    onAddProject: () => {},
    onRefresh: () => {},
    onHostFilterChange: () => {},
    onDialsChange: () => {},
    onProjectOrderChange,
    onPinToggle: async () => {},
    onRename: async () => {},
    onFork: async () => {},
    onArchiveToggle: async () => {},
    onDelete: async () => {},
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(SessionSidebar as never, { target, props } as never));
  flushSync();
  return { root: target, props, onProjectOrderChange };
}

const order = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>('[data-reorder-toggle]')].map((el) => el.dataset.reorderToggle);
const header = (root: ParentNode, key: string) =>
  root.querySelector<HTMLElement>(`[data-reorder-toggle="${key}"]`)!;
const sidebar = (root: ParentNode) => root.querySelector<HTMLElement>('aside')!;
const agentChip = (root: ParentNode, name: string) =>
  [...root.querySelectorAll<HTMLElement>('button[aria-pressed]')].find((b) => b.textContent?.trim() === name)!;
const notice = (root: ParentNode) => root.querySelector<HTMLElement>('[data-order-notice]');

function click(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  flushSync();
}

function press(el: Element, key: string, init: KeyboardEventInit = {}) {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  flushSync();
}

/** jsdom has no PointerEvent; the sidebar only needs the event type. */
function pointer(el: Element, type: 'pointerenter' | 'pointerleave') {
  el.dispatchEvent(new Event(type));
  flushSync();
}

function openViewMenu(root: ParentNode) {
  click(root.querySelector('button[aria-label="Grouping, ordering and filters"]')!);
  return document.querySelector<HTMLElement>('[role="menu"]')!;
}

function openProjectOrder(root: ParentNode) {
  const menu = openViewMenu(root);
  click(menu.querySelector('[data-section-toggle="projectOrder"]')!);
  const options = [...menu.querySelectorAll<HTMLElement>('[data-section="projectOrder"] [role="menuitemradio"]')];
  return { menu, options };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('Project order choice in the view menu', () => {
  it('is offered only while sessions are grouped by project', () => {
    const { root } = renderSidebar({ groupBy: 'updated' });
    expect(openViewMenu(root).querySelector('[data-section-toggle="projectOrder"]')).toBeNull();
  });

  it('shows the current mode and no longer offers a reset', () => {
    const { root } = renderSidebar({ projectOrderMode: 'manual', projectOrder: ['docs site'] });
    const { menu, options } = openProjectOrder(root);
    expect(menu.querySelector('[data-section-toggle="projectOrder"]')!.textContent).toContain('Manual');
    expect(options.map((o) => [o.textContent?.trim(), o.getAttribute('aria-checked')])).toEqual([
      ['As I arranged them', 'true'],
      ['Most recent first', 'false'],
    ]);
    expect(menu.textContent).not.toContain('Reset project order');
  });

  it('keeps the saved manual order when switching to Most recent first and back', () => {
    const saved = ['api server', 'docs site', 'demo app'];
    const { root, props, onProjectOrderChange } = renderSidebar({
      projectOrderMode: 'manual',
      projectOrder: saved,
    });
    expect(order(root)).toEqual(saved);

    click(openProjectOrder(root).options[1]);
    expect(onProjectOrderChange).toHaveBeenLastCalledWith(saved, 'recent');
    props.projectOrderMode = 'recent';
    flushSync();
    expect(order(root)).toEqual(['demo app', 'docs site', 'api server']);

    click(document.querySelector<HTMLElement>('[data-section="projectOrder"] [role="menuitemradio"]')!);
    expect(onProjectOrderChange).toHaveBeenLastCalledWith(saved, 'manual');
    props.projectOrderMode = 'manual';
    flushSync();
    expect(order(root)).toEqual(saved);
  });

  it('starts Manual from the order on screen when nothing is saved yet', () => {
    const { root, onProjectOrderChange } = renderSidebar();
    click(openProjectOrder(root).options[0]);
    expect(onProjectOrderChange).toHaveBeenLastCalledWith(
      ['demo app', 'docs site', 'api server'],
      'manual',
    );
  });

  it('saves the order on screen when Manual was chosen elsewhere with nothing saved', () => {
    const { onProjectOrderChange } = renderSidebar({ projectOrderMode: 'manual' });
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(
      ['demo app', 'docs site', 'api server'],
      'manual',
    );
  });

  it('starts Manual with every project when an agent is selected, not only the ones listed', () => {
    const { root, onProjectOrderChange } = renderSidebar();
    click(agentChip(root, 'Alpha'));
    // Docs Site belongs to the other agent and is not listed.
    expect(order(root)).toEqual(['demo app', 'api server']);

    click(openProjectOrder(root).options[0]);
    expect(onProjectOrderChange).toHaveBeenLastCalledWith(
      ['demo app', 'docs site', 'api server'],
      'manual',
    );
  });

  it('starts Manual with every project while a search is typed', () => {
    // Manual chosen in Settings while the sidebar shows search results.
    const { root, props, onProjectOrderChange } = renderSidebar();
    const search = root.querySelector<HTMLInputElement>('input[aria-label="Search sessions"]')!;
    search.value = 'Docs';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    props.projectOrderMode = 'manual';
    flushSync();
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(
      ['demo app', 'docs site', 'api server'],
      'manual',
    );
  });

  it('seeds hidden projects from regular activity and keeps empty configured projects movable', () => {
    const { root, onProjectOrderChange } = renderSidebar({
      projects: [{ id: 'builds', name: 'Builds', path: '/workspace/builds' }],
      sessions: [
        ...SESSIONS,
        { ...session('run1', 'Docs Site', NOW, 'agent-beta'), title: 'Check docs' },
        { ...session('run2', 'Builds', NOW + 1), title: 'Check builds' },
      ],
      smartFolders: [{ id: 'a', name: 'Checks', titlePrefix: 'Check ', open: false, alsoShowInRegular: false }],
    });
    expect(order(root)).toEqual(['demo app', 'docs site', 'api server', 'builds']);
    expect(header(root, 'builds').ariaLabel).toContain('empty, 0 sessions');
    click(agentChip(root, 'Alpha'));
    expect(order(root)).toEqual(['demo app', 'api server']);
    expect(root.querySelector('section[aria-label="Smart Folders"]')?.textContent).toContain('(1)');
    press(header(root, 'api server'), 'ArrowUp', { altKey: true });
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(
      ['api server', 'builds', 'demo app', 'docs site'], 'manual',
    );
  });

  it('names the automatic order By name while the ordering lists projects by name', () => {
    const { root } = renderSidebar({ orderBy: 'title' });
    expect(openProjectOrder(root).options.map((o) => o.textContent?.trim())).toEqual([
      'As I arranged them',
      'By name',
    ]);
  });

  it('uses the mode that keeps the list unchanged when none is given', () => {
    const withOrder = renderSidebar({ projectOrderMode: undefined, projectOrder: ['api server'] });
    expect(order(withOrder.root)).toEqual(['api server', 'demo app', 'docs site']);
    const without = renderSidebar({ projectOrderMode: undefined });
    expect(order(without.root)).toEqual(['demo app', 'docs site', 'api server']);
  });
});

describe('moving a project', () => {
  it('in Most recent first switches to Manual, seeded from the order on screen, and says so', () => {
    const { root, onProjectOrderChange } = renderSidebar({ projectOrder: ['api server', 'demo app'] });
    expect(notice(root)).toBeNull();

    press(header(root, 'api server'), 'ArrowUp', { altKey: true });
    // On screen: demo app, docs site, api server. The older saved order is not used.
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(
      ['demo app', 'api server', 'docs site'],
      'manual',
    );
    expect(notice(root)?.textContent?.trim()).toBe('Project order is now Manual');
    expect(root.querySelector('[aria-live="polite"]')!.textContent).toContain('Project order is now Manual.');

    vi.advanceTimersByTime(6000);
    flushSync();
    expect(notice(root)).toBeNull();
  });

  it('in Manual edits the saved order without a notice', () => {
    const { root, onProjectOrderChange } = renderSidebar({
      projectOrderMode: 'manual',
      projectOrder: ['api server', 'docs site', 'demo app'],
    });
    press(header(root, 'api server'), 'ArrowDown', { altKey: true });
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(['docs site', 'api server', 'demo app']);
    expect(notice(root)).toBeNull();
  });

  it('does nothing, and keeps the mode, for a move past the end', () => {
    const { root, onProjectOrderChange } = renderSidebar();
    press(header(root, 'demo app'), 'ArrowUp', { altKey: true });
    expect(onProjectOrderChange).not.toHaveBeenCalled();
    expect(root.querySelector('[aria-live="polite"]')!.textContent).toContain('already first');
  });

  it('works with an agent selected and keeps the place of the projects that agent hides', () => {
    const { root, onProjectOrderChange } = renderSidebar({
      projectOrderMode: 'manual',
      projectOrder: ['demo app', 'docs site', 'api server'],
    });
    click(agentChip(root, 'Alpha'));
    // Docs Site belongs to the other agent and is not listed.
    expect(order(root)).toEqual(['demo app', 'api server']);
    expect(header(root, 'api server').closest('[data-reorder-group]')).not.toBeNull();

    press(header(root, 'api server'), 'ArrowUp', { altKey: true });
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(['api server', 'demo app', 'docs site']);
  });
});

describe('projects in the "other projects" drawer', () => {
  const CONFIGURED: ProjectConfig[] = [{ id: 'cli-tool', name: 'CLI Tool', path: '/workspace/cli-tool' }];

  function openDrawer() {
    const view = renderSidebar({ projects: CONFIGURED });
    click(agentChip(view.root, 'Alpha'));
    click(view.root.querySelector('[data-other-projects-toggle]')!);
    return view;
  }

  it('cannot be moved from the keyboard and announce nothing', () => {
    const { root, onProjectOrderChange } = openDrawer();
    const row = header(root, 'cli tool');
    expect(row.closest('[data-reorder-group]')).toBeNull();
    expect(row.getAttribute('aria-keyshortcuts')).toBeNull();

    press(row, 'ArrowUp', { altKey: true });
    press(row, 'ArrowDown', { altKey: true });
    expect(onProjectOrderChange).not.toHaveBeenCalled();
    expect(root.querySelector('[aria-live="polite"]')!.textContent).toBe('');
  });

  it('do not start a drag', () => {
    const { root, onProjectOrderChange } = openDrawer();
    const row = header(root, 'cli tool');
    const at = (type: string, y: number) =>
      Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        button: 0,
        pointerId: 1,
        clientX: 10,
        clientY: y,
      });
    row.dispatchEvent(at('pointerdown', 10));
    window.dispatchEvent(at('pointermove', 60));
    flushSync();
    expect(root.querySelector('.iris-drop-line')).toBeNull();
    expect(document.body.style.cursor).toBe('');
    window.dispatchEvent(at('pointerup', 60));
    flushSync();
    expect(onProjectOrderChange).not.toHaveBeenCalled();
  });

  it('keep their place when a listed project is moved in Most recent first', () => {
    const { root, onProjectOrderChange } = openDrawer();
    // Listed for Alpha: demo app, api server. Hidden: docs site (other agent), cli tool (no sessions).
    // Each hidden project stays behind the neighbour it had: docs site after demo app,
    // cli tool after api server.
    press(header(root, 'api server'), 'ArrowUp', { altKey: true });
    expect(onProjectOrderChange).toHaveBeenCalledExactlyOnceWith(
      ['api server', 'cli tool', 'demo app', 'docs site'],
      'manual',
    );
  });
});

describe('Most recent first holds still while the sidebar is in use', () => {
  const docsUpdated = () => [
    SESSIONS[0],
    { ...SESSIONS[1], updatedAt: NOW + 50 },
    SESSIONS[2],
  ];

  it('moves a project up when one of its sessions is updated and the sidebar is idle', () => {
    const { root, props } = renderSidebar();
    props.sessions = docsUpdated();
    flushSync();
    expect(order(root)).toEqual(['docs site', 'demo app', 'api server']);
  });

  it('keeps the order while the pointer is over the sidebar and applies it when it leaves', () => {
    const { root, props } = renderSidebar();
    pointer(sidebar(root), 'pointerenter');
    props.sessions = docsUpdated();
    flushSync();
    expect(order(root)).toEqual(['demo app', 'docs site', 'api server']);

    pointer(sidebar(root), 'pointerleave');
    expect(order(root)).toEqual(['docs site', 'demo app', 'api server']);
  });

  it('keeps the order while keyboard focus is inside the sidebar', () => {
    const { root, props } = renderSidebar();
    header(root, 'api server').focus();
    flushSync();
    props.sessions = docsUpdated();
    flushSync();
    expect(order(root)).toEqual(['demo app', 'docs site', 'api server']);

    header(root, 'api server').blur();
    flushSync();
    expect(order(root)).toEqual(['docs site', 'demo app', 'api server']);
  });

  it('lists a project that appears during a hold without moving the others', () => {
    const { root, props } = renderSidebar();
    pointer(sidebar(root), 'pointerenter');
    props.sessions = [...docsUpdated(), session('s-new', 'Billing', NOW + 60)];
    flushSync();
    expect(order(root)).toEqual(['billing', 'demo app', 'docs site', 'api server']);

    pointer(sidebar(root), 'pointerleave');
    expect(order(root)).toEqual(['billing', 'docs site', 'demo app', 'api server']);
  });

  it('still updates the sessions inside a project during a hold', () => {
    const { root, props } = renderSidebar();
    pointer(sidebar(root), 'pointerenter');
    props.sessions = [...SESSIONS, { ...session('s-docs-2', 'Docs Site', NOW + 70), title: 'Fresh docs task' }];
    flushSync();
    expect(order(root)).toEqual(['demo app', 'docs site', 'api server']);
    expect(root.textContent).toContain('Fresh docs task');
  });

  it('does not hold a manual order back', () => {
    const { root, props } = renderSidebar({ projectOrderMode: 'manual', projectOrder: ['api server'] });
    pointer(sidebar(root), 'pointerenter');
    props.projectOrder = ['docs site', 'api server'];
    flushSync();
    expect(order(root)).toEqual(['docs site', 'api server', 'demo app']);
  });
});
