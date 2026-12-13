// @vitest-environment jsdom
/**
 * The host selection on screen: the header's All pill and host pills, the sidebar's agent
 * chips grouped by host, the agent filter following the host, and the row that scrolls
 * sideways when the chips do not fit.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, HostConfig, HostHealthStatus, SessionSummary } from '../types';
import HostFilterStrip from './HostFilterStrip.svelte';
import SessionSidebar from './SessionSidebar.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote Host', baseUrl: 'http://192.0.2.10:8642', secretRef: 'iris:host:host-remote' },
];

function agent(id: string, name: string, hostId: string): AgentConfig {
  return { id, hostId, profile: id, name, color: '#6366f1', defaultProject: null };
}

const AGENTS: AgentConfig[] = [
  agent('agent-alpha', 'Alpha', 'host-local'),
  agent('agent-gamma', 'Gamma', 'host-remote'),
  agent('agent-beta', 'Beta', 'host-local'),
];

function health(id: string, name: string, overrides: Partial<HostHealthStatus> = {}): HostHealthStatus {
  return {
    hostId: id,
    name,
    baseUrl: 'http://127.0.0.1:8642',
    online: true,
    status: 'ok',
    version: '1.0.0',
    gatewayState: null,
    activeRuns: 0,
    latencyMs: 12,
    hasSecret: true,
    error: null,
    ...overrides,
  };
}

function session(agentId: string, hostId: string, title: string): SessionSummary {
  return {
    id: `session-${agentId}`,
    title,
    preview: '',
    hostId,
    agentId,
    agentName: agentId,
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
  };
}

const SESSIONS = [
  session('agent-alpha', 'host-local', 'Alpha session'),
  session('agent-beta', 'host-local', 'Beta session'),
  session('agent-gamma', 'host-remote', 'Gamma session'),
];

const mounted: Array<Record<string, unknown>> = [];

function render<P extends Record<string, unknown>>(component: unknown, initial: P) {
  const props = $state({ ...initial });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(component as never, { target, props } as never));
  flushSync();
  return {
    root: target,
    set(patch: Partial<P>) {
      Object.assign(props, patch);
      flushSync();
    },
  };
}

function renderSidebar(overrides: Record<string, unknown> = {}) {
  return render(SessionSidebar, {
    hosts: HOSTS,
    agents: AGENTS,
    projects: [],
    sessions: SESSIONS,
    errors: [],
    loading: false,
    selectedSessionKey: null,
    hostFilter: null as string | null,
    groupBy: 'none',
    orderBy: 'updated',
    orderDirection: 'desc',
    density: 'comfortable',
    projectOrder: [],
    collapsedGroups: [],
    onCollapsedGroupsChange: () => {},
    onSelectSession: () => {},
    onNewSession: () => {},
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
    ...overrides,
  });
}

function click(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  flushSync();
}

const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const pills = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
const pill = (root: ParentNode, name: string) => pills(root).find((b) => text(b).startsWith(name))!;
const pressed = (root: ParentNode) => pills(root).filter((b) => b.getAttribute('aria-pressed') === 'true').map(text);

const chipRow = (root: ParentNode) => root.querySelector<HTMLElement>('[aria-label="Filter by agent"]')!;
/** The chip row as read left to right: host labels in brackets, then chip names. */
const chipRowItems = (root: ParentNode) =>
  [...chipRow(root).querySelectorAll<HTMLElement>('[data-chip-host], button')].map((el) =>
    el.matches('button') ? text(el) : `[${text(el)}]`,
  );
const selectedChip = (root: ParentNode) => pressed(chipRow(root));
const listedSessions = (root: ParentNode) =>
  ['Alpha session', 'Beta session', 'Gamma session'].filter((title) => root.textContent?.includes(title));

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

it('scopes Smart Folder rows, counts, approvals and search to the selected host and agent', () => {
  const { root, set } = renderSidebar({
    sessions: SESSIONS.map((s) => ({ ...s, title: 'Run ' + s.title })),
    smartFolders: [{ id: 'runs', name: 'Runs', titlePrefix: 'Run', open: true, alsoShowInRegular: false }],
    hasExternalApproval: (s: SessionSummary) => s.agentId === 'agent-gamma',
  });
  const folder = root.querySelector('section[aria-label="Smart Folders"]')!;
  expect(text(folder)).toContain('(3) 1 needs approval');
  set({ hostFilter: 'host-local' });
  click(pill(chipRow(root), 'All'));
  expect(text(folder)).toContain('(2)');
  expect(text(folder)).not.toContain('approval');
  expect(listedSessions(folder)).toEqual(['Alpha session', 'Beta session']);
  click(pill(chipRow(root), 'Beta'));
  expect(text(folder)).toContain('(1)');
  expect(listedSessions(folder)).toEqual(['Beta session']);
  const search = root.querySelector<HTMLInputElement>('[aria-label="Search sessions"]')!;
  search.value = 'Run';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  expect(listedSessions(root)).toEqual(['Beta session']);
  expect(folder.isConnected).toBe(false);
});

describe('header host pills', () => {
  const HEALTH = [health('host-local', 'Local Host'), health('host-remote', 'Remote Host', { online: false })];

  function renderStrip(hostFilter: string | null) {
    const onHostFilterChange = vi.fn();
    const view = render(HostFilterStrip, {
      hosts: HEALTH,
      hostFilter,
      configuredCount: 2,
      onHostFilterChange,
    });
    return { ...view, onHostFilterChange };
  }

  it('puts an active All pill first when no host is selected', () => {
    const { root } = renderStrip(null);
    expect(pills(root).map(text)).toEqual(['All', 'Local Host 12ms', 'Remote Host offline']);
    expect(pressed(root)).toEqual(['All']);
    expect(pill(root, 'All').title).toBe('Show agents and sessions from every host');
  });

  it('marks exactly one pill as active for every selection', () => {
    for (const [filter, active] of [
      [null, 'All'],
      ['host-local', 'Local Host 12ms'],
      ['host-remote', 'Remote Host offline'],
    ] as const) {
      const { root } = renderStrip(filter);
      expect(pressed(root)).toEqual([active]);
    }
  });

  it('selects a host, returns to All from the selected host, and from the All pill', () => {
    const { root, onHostFilterChange, set } = renderStrip(null);
    click(pill(root, 'Local Host'));
    expect(onHostFilterChange).toHaveBeenLastCalledWith('host-local');
    set({ hostFilter: 'host-local' });
    click(pill(root, 'Remote Host'));
    expect(onHostFilterChange).toHaveBeenLastCalledWith('host-remote');
    click(pill(root, 'Local Host'));
    expect(onHostFilterChange).toHaveBeenLastCalledWith(null);
    click(pill(root, 'All'));
    expect(onHostFilterChange).toHaveBeenLastCalledWith(null);
  });

  it('keeps what a host pill shows and its tooltip', () => {
    const { root } = renderStrip(null);
    expect(pill(root, 'Local Host').title).toBe('Local Host (http://127.0.0.1:8642) — ok v1.0.0');
  });

  it('keeps the All pill outside the slot that scrolls', () => {
    const { root } = renderStrip(null);
    const slot = root.querySelector('[aria-label="Configured hosts"]')!;
    expect(slot.contains(pill(root, 'All'))).toBe(false);
    expect(slot.contains(pill(root, 'Remote Host'))).toBe(true);
  });

  it('labels the group "Hosts" with a muted label that is not a control', () => {
    const { root } = renderStrip(null);
    const group = root.querySelector<HTMLElement>('[data-host-filter]')!;
    const label = root.querySelector<HTMLElement>('[data-host-filter-label]')!;
    expect(text(label)).toBe('Hosts');
    expect(group.getAttribute('role')).toBe('group');
    expect(group.getAttribute('aria-labelledby')).toBe(label.id);
    expect(group.hasAttribute('aria-label')).toBe(false);
    // The label comes first, and every pill is inside the group it names.
    expect(group.firstElementChild).toBe(label);
    expect(pills(group).length).toBe(3);
    expect(label.tagName).toBe('SPAN');
    expect(label.hasAttribute('tabindex')).toBe(false);
    expect([...label.classList]).toContain('iris-dim');
    // It is the first thing to go in a narrow window: shown from the `lg` width up only.
    expect([...label.classList]).toEqual(expect.arrayContaining(['hidden', 'lg:inline']));
  });

  it('keeps the label with a single host', () => {
    const { root } = render(HostFilterStrip, {
      hosts: HEALTH.slice(0, 1),
      hostFilter: null,
      configuredCount: 1,
      onHostFilterChange: () => {},
    });
    expect(root.querySelector('[data-host-filter-label]')).not.toBeNull();
    expect(pills(root).map(text)).toEqual(['All', 'Local Host 12ms']);
  });

  it('shows no separate label while the host count stands in for the pills', () => {
    const { root } = render(HostFilterStrip, {
      hosts: [],
      hostFilter: null,
      configuredCount: 2,
      onHostFilterChange: () => {},
    });
    expect(root.querySelector('[data-host-filter-label]')).toBeNull();
    expect(root.querySelector('[data-host-filter]')!.getAttribute('aria-label')).toBe('Hosts');
  });

  it('shows the host count until the status of the hosts has loaded', () => {
    const { root } = render(HostFilterStrip, {
      hosts: [],
      hostFilter: null,
      configuredCount: 2,
      onHostFilterChange: () => {},
    });
    expect(text(root)).toBe('All Hosts: 2');
  });
});

describe('agent chips by host', () => {
  it('groups the chips by host with a label per host in the All hosts view', () => {
    const { root } = renderSidebar();
    expect(chipRowItems(root)).toEqual(['All', '[Local Host]', 'Alpha', 'Beta', '[Remote Host]', 'Gamma']);
    expect(pill(chipRow(root), 'Gamma').title).toBe('Gamma on Remote Host');
  });

  it('shows no host labels for a selected host', () => {
    const { root } = renderSidebar({ hostFilter: 'host-remote' });
    expect(chipRowItems(root)).toEqual(['All', 'Gamma']);
    expect(pill(chipRow(root), 'Gamma').title).toBe('');
  });

  it('shows no host labels when one host is configured', () => {
    const { root } = renderSidebar({
      hosts: HOSTS.slice(0, 1),
      agents: AGENTS.filter((a) => a.hostId === 'host-local'),
    });
    expect(chipRowItems(root)).toEqual(['All', 'Alpha', 'Beta']);
    expect(pill(chipRow(root), 'Alpha').title).toBe('');
  });

  it('keeps the chips own All chip, which clears the agent filter', () => {
    const { root } = renderSidebar();
    click(pill(chipRow(root), 'Beta'));
    expect(listedSessions(root)).toEqual(['Beta session']);
    click(pill(chipRow(root), 'All'));
    expect(selectedChip(root)).toEqual(['All']);
    expect(listedSessions(root)).toEqual(['Alpha session', 'Beta session', 'Gamma session']);
  });
});

describe('agent chip the sidebar opens on', () => {
  it('starts on the given agent, with the list filtered to it', () => {
    const onAgentFilterChange = vi.fn();
    const { root } = renderSidebar({ initialAgentFilter: 'agent-beta', onAgentFilterChange });
    expect(selectedChip(root)).toEqual(['Beta']);
    expect(listedSessions(root)).toEqual(['Beta session']);
    expect([...chipRow(root).querySelectorAll('[data-overflow-current]')].map(text)).toEqual(['Beta']);
    expect(onAgentFilterChange).toHaveBeenLastCalledWith('agent-beta');
  });

  it('keeps that agent under a selected host that has it', () => {
    const { root } = renderSidebar({ initialAgentFilter: 'agent-beta', hostFilter: 'host-local' });
    expect(selectedChip(root)).toEqual(['Beta']);
  });

  it('lets another chip, or All, be chosen afterwards as usual', () => {
    const { root } = renderSidebar({ initialAgentFilter: 'agent-beta' });
    click(pill(chipRow(root), 'Gamma'));
    expect(listedSessions(root)).toEqual(['Gamma session']);
    click(pill(chipRow(root), 'All'));
    expect(selectedChip(root)).toEqual(['All']);
    expect(listedSessions(root)).toEqual(['Alpha session', 'Beta session', 'Gamma session']);
  });

  it('starts on All agents without one', () => {
    const { root } = renderSidebar();
    expect(selectedChip(root)).toEqual(['All']);
  });
});

describe('agent filter after the host changes', () => {
  it('does not keep an agent the newly selected host does not have', () => {
    const { root, set } = renderSidebar();
    click(pill(chipRow(root), 'Alpha'));
    expect(listedSessions(root)).toEqual(['Alpha session']);

    set({ hostFilter: 'host-remote' });
    expect(selectedChip(root)).toEqual(['Gamma']);
    expect(listedSessions(root)).toEqual(['Gamma session']);
  });

  it('keeps the selected agent when it is on the newly selected host', () => {
    const { root, set } = renderSidebar();
    click(pill(chipRow(root), 'Beta'));
    set({ hostFilter: 'host-local' });
    expect(selectedChip(root)).toEqual(['Beta']);
    expect(listedSessions(root)).toEqual(['Beta session']);
  });

  it('shows every agent again in the All hosts view', () => {
    const { root, set } = renderSidebar({ hostFilter: 'host-local' });
    expect(selectedChip(root)).toEqual(['Alpha']);
    set({ hostFilter: null });
    expect(selectedChip(root)).toEqual(['All']);
    expect(listedSessions(root)).toEqual(['Alpha session', 'Beta session', 'Gamma session']);
  });

  it('clears the filter when the selected agent is removed', () => {
    const { root, set } = renderSidebar();
    click(pill(chipRow(root), 'Gamma'));
    expect(listedSessions(root)).toEqual(['Gamma session']);

    set({ agents: AGENTS.filter((a) => a.id !== 'agent-gamma'), sessions: SESSIONS.slice(0, 2) });
    expect(selectedChip(root)).toEqual(['All']);
    expect(listedSessions(root)).toEqual(['Alpha session', 'Beta session']);
  });

  it('clears the filter when the selected agent moves off the selected host', () => {
    const { root, set } = renderSidebar({ hostFilter: 'host-local' });
    click(pill(chipRow(root), 'Beta'));
    set({ agents: AGENTS.map((a) => (a.id === 'agent-beta' ? { ...a, hostId: 'host-remote' } : a)) });
    expect(selectedChip(root)).toEqual(['All']);
    expect(listedSessions(root)).toEqual(['Alpha session', 'Beta session']);
  });
});

describe('chip row that does not fit', () => {
  /** Give the row the scroll figures a layout engine would report. */
  function layOut(root: ParentNode, figures: { scrollLeft: number; scrollWidth: number; clientWidth: number }) {
    const scroller = chipRow(root);
    for (const [key, value] of Object.entries(figures)) {
      Object.defineProperty(scroller, key, { value, writable: true, configurable: true });
    }
    scroller.scrollTo = ((options: ScrollToOptions) => {
      scroller.scrollLeft = options.left ?? 0;
    }) as typeof scroller.scrollTo;
    scroller.dispatchEvent(new Event('scroll'));
    flushSync();
    return scroller;
  }

  const arrows = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLButtonElement>('.iris-overflow-arrow')].map((b) => b.getAttribute('aria-label'));
  const arrow = (root: ParentNode, label: string) =>
    root.querySelector<HTMLButtonElement>(`.iris-overflow-arrow[aria-label="${label}"]`)!;

  function wheel(el: Element, init: WheelEventInit) {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
    el.dispatchEvent(event);
    flushSync();
    return event;
  }

  it('shows no arrows and no fade while everything fits', () => {
    const { root } = renderSidebar();
    layOut(root, { scrollLeft: 0, scrollWidth: 200, clientWidth: 200 });
    expect(arrows(root)).toEqual([]);
    const row = chipRow(root).parentElement!;
    expect(row.hasAttribute('data-overflow-left')).toBe(false);
    expect(row.hasAttribute('data-overflow-right')).toBe(false);
  });

  it('shows an arrow and a fade only on a side that hides chips', () => {
    const { root } = renderSidebar();
    const scroller = layOut(root, { scrollLeft: 0, scrollWidth: 600, clientWidth: 200 });
    const row = scroller.parentElement!;
    expect(arrows(root)).toEqual(['Scroll right']);
    expect(row.getAttribute('data-overflow-right')).toBe('true');
    expect(row.hasAttribute('data-overflow-left')).toBe(false);

    layOut(root, { scrollLeft: 150, scrollWidth: 600, clientWidth: 200 });
    expect(arrows(root)).toEqual(['Scroll left', 'Scroll right']);

    layOut(root, { scrollLeft: 400, scrollWidth: 600, clientWidth: 200 });
    expect(arrows(root)).toEqual(['Scroll left']);
    expect(row.getAttribute('data-overflow-left')).toBe('true');
    expect(row.hasAttribute('data-overflow-right')).toBe(false);
  });

  it('scrolls with the arrows until the end is reached', () => {
    const { root } = renderSidebar();
    const scroller = layOut(root, { scrollLeft: 0, scrollWidth: 400, clientWidth: 200 });
    click(arrow(root, 'Scroll right'));
    expect(scroller.scrollLeft).toBe(140);
    click(arrow(root, 'Scroll right'));
    expect(scroller.scrollLeft).toBe(200);
    expect(arrows(root)).toEqual(['Scroll left']);
    click(arrow(root, 'Scroll left'));
    expect(scroller.scrollLeft).toBe(60);
  });

  it('scrolls sideways on a vertical wheel and keeps the event', () => {
    const { root } = renderSidebar();
    const scroller = layOut(root, { scrollLeft: 0, scrollWidth: 600, clientWidth: 200 });
    const event = wheel(pill(scroller, 'Alpha'), { deltaY: 120 });
    expect(event.defaultPrevented).toBe(true);
    expect(scroller.scrollLeft).toBe(120);
    expect(arrows(root)).toEqual(['Scroll left', 'Scroll right']);
  });

  it('releases the wheel at either end and when nothing is hidden', () => {
    const { root } = renderSidebar();
    const scroller = layOut(root, { scrollLeft: 400, scrollWidth: 600, clientWidth: 200 });
    expect(wheel(scroller, { deltaY: 120 }).defaultPrevented).toBe(false);
    expect(scroller.scrollLeft).toBe(400);

    layOut(root, { scrollLeft: 0, scrollWidth: 600, clientWidth: 200 });
    expect(wheel(scroller, { deltaY: -120 }).defaultPrevented).toBe(false);

    layOut(root, { scrollLeft: 0, scrollWidth: 200, clientWidth: 200 });
    expect(wheel(scroller, { deltaY: 120 }).defaultPrevented).toBe(false);
  });

  it('leaves Ctrl+wheel to the text size', () => {
    const { root } = renderSidebar();
    const scroller = layOut(root, { scrollLeft: 0, scrollWidth: 600, clientWidth: 200 });
    expect(wheel(scroller, { deltaY: 120, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(scroller.scrollLeft).toBe(0);
  });

  it('marks the selected chip as the one to keep in view', () => {
    const { root } = renderSidebar();
    const current = () => [...chipRow(root).querySelectorAll('[data-overflow-current]')].map(text);
    expect(current()).toEqual(['All']);
    click(pill(chipRow(root), 'Gamma'));
    expect(current()).toEqual(['Gamma']);
  });
});

describe('other configured projects drawer under an agent filter', () => {
  const PROJECTS = [
    { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
    { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
    { id: 'cli-tool', name: 'CLI Tool', path: '/workspace/cli-tool' },
  ];

  it('tucks unmatched configured projects into a collapsed drawer when filtered by agent', () => {
    const onNewSession = vi.fn();
    const onAgentFilterChange = vi.fn();
    const { root } = renderSidebar({
      groupBy: 'project',
      projects: PROJECTS,
      onNewSession,
      onAgentFilterChange,
    });

    // With All selected, every configured project is in the main list and no drawer appears.
    expect(root.querySelector('[data-other-projects-toggle]')).toBeNull();
    expect(root.textContent).toContain('Demo App');
    expect(root.textContent).toContain('Docs Site');
    expect(root.textContent).toContain('CLI Tool');

    // Filter to Alpha (which only has a session in Demo App).
    click(pill(chipRow(root), 'Alpha'));
    expect(onAgentFilterChange).toHaveBeenLastCalledWith('agent-alpha');

    const toggle = root.querySelector<HTMLButtonElement>('[data-other-projects-toggle]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(text(toggle)).toBe('2 other projects');
    expect(root.textContent).not.toContain('Docs Site');

    // Expanding reveals the remaining configured projects and lets the user start a session
    // for the filtered agent directly in one of them.
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(root.textContent).toContain('Docs Site');
    expect(root.textContent).toContain('CLI Tool');

    const newInDocs = root.querySelector<HTMLButtonElement>('button[aria-label="New session in Docs Site"]')!;
    expect(newInDocs).not.toBeNull();
    click(newInDocs);
    expect(onNewSession).toHaveBeenCalledWith({
      preferredAgentId: 'agent-alpha',
      projectPath: '/workspace/docs-site',
      projectName: 'Docs Site',
    });

    // Clearing the agent filter removes the drawer and restores all projects to the main list.
    click(pill(chipRow(root), 'All'));
    expect(onAgentFilterChange).toHaveBeenLastCalledWith(null);
    expect(root.querySelector('[data-other-projects-toggle]')).toBeNull();
    expect(root.textContent).toContain('Docs Site');
  });
});
