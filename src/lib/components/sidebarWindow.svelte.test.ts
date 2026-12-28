// @vitest-environment jsdom
/**
 * End-to-end component tests for virtualized sidebar rendering across every sidebar feature:
 * bounded DOM counts, scrolling top-to-bottom and back, off-screen selection & reveal,
 * search & clearing, group collapse/expand (date, project, Smart Folder), drag-and-drop
 * pinning/reordering, context menus, inline rename, auto-naming on scroll, unread badges,
 * density modes, and phone/narrow drawer viewport.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeContextMenu } from '../contextMenu.svelte';
import ContextMenuHost from './ContextMenuHost.svelte';
import SessionSidebar from './SessionSidebar.svelte';
import type { AgentConfig, HostConfig, ProjectConfig, SessionSummary, SmartFolderRule } from '../types';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];

const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];

const PROJECTS: ProjectConfig[] = [
  { id: 'proj-alpha', name: 'Demo App', path: '/workspace/demo-app', defaultAgentId: null },
  { id: 'proj-beta', name: 'Docs Site', path: '/workspace/docs-site', defaultAgentId: null },
];

const NOW = 1_760_000_000;

function makeSessions(count: number, overrides?: (i: number) => Partial<SessionSummary>): SessionSummary[] {
  return Array.from({ length: count }, (_, i) => {
    // Spread timestamps across today, yesterday, and older months so multiple date buckets exist.
    const ageSec = i < 40 ? 60 + i * 120 : 86_400 * (2 + Math.floor((i - 40) / 30)) + i * 30;
    const agent = AGENTS[i % AGENTS.length];
    const project = PROJECTS[i % PROJECTS.length];
    return {
      id: `sess-${String(i).padStart(4, '0')}`,
      title: `Session item ${i}`,
      preview: `Preview ${i}`,
      hostId: 'host-local',
      agentId: agent.id,
      agentName: agent.name,
      agentColor: agent.color,
      projectName: project.name,
      cwd: project.path,
      gitBranch: 'main',
      model: 'claude-sonnet-4',
      provider: 'anthropic',
      status: 'idle',
      pinned: false,
      archived: false,
      createdAt: NOW - ageSec - 300,
      updatedAt: NOW - ageSec,
      messageCount: 4,
      ...overrides?.(i),
    };
  });
}

const mounted: Array<Record<string, unknown>> = [];

function setScrollerMetrics(el: HTMLElement, { clientHeight = 600, scrollHeight = 40_000 } = {}) {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
}

function scrollToY(el: HTMLElement, y: number) {
  el.scrollTop = y;
  el.dispatchEvent(new Event('scroll'));
  flushSync();
}

function renderSidebar(overrides: Record<string, unknown> = {}) {
  const onSelectSession = vi.fn();
  const onPinToggle = vi.fn(async () => {});
  const onRename = vi.fn(async () => {});
  const onTitleWanted = vi.fn();
  const onProjectOrderChange = vi.fn();
  let collapsed = (overrides.collapsedGroups as string[] | undefined) ?? [];
  const props = $state<Record<string, unknown>>({
    hosts: HOSTS,
    agents: AGENTS,
    projects: PROJECTS,
    sessions: makeSessions(500),
    smartFolders: [] as SmartFolderRule[],
    errors: [],
    loading: false,
    selectedSessionKey: null,
    hostFilter: null,
    groupBy: 'updated',
    orderBy: 'updated',
    orderDirection: 'desc',
    density: 'comfortable',
    textSize: 100,
    projectOrder: [],
    projectOrderMode: 'recent',
    collapsedGroups: collapsed,
    onCollapsedGroupsChange: (next: string[]) => {
      collapsed = next;
      props.collapsedGroups = next;
    },
    onSelectSession,
    onNewSession: vi.fn(),
    onAddProject: vi.fn(),
    onRefresh: vi.fn(),
    onHostFilterChange: vi.fn(),
    onDialsChange: vi.fn(),
    onProjectOrderChange,
    onPinToggle,
    onRename,
    onTitleWanted,
    onFork: vi.fn(async () => {}),
    onArchiveToggle: vi.fn(async () => {}),
    onDelete: vi.fn(async () => {}),
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  const menuTarget = document.createElement('div');
  document.body.appendChild(menuTarget);
  mounted.push(mount(ContextMenuHost as never, { target: menuTarget } as never));
  mounted.push(mount(SessionSidebar as never, { target, props } as never));
  flushSync();
  const scroller = target.querySelector<HTMLElement>('[data-zoom-scroll]')!;
  setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 50_000 });
  return {
    root: target,
    scroller,
    props,
    onSelectSession,
    onPinToggle,
    onRename,
    onTitleWanted,
    onProjectOrderChange,
  };
}

const rowTitles = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>('[data-session-row] button span.block.truncate')].map(
    (el) => el.textContent!.trim(),
  );

const rows = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-session-row]')];

function typeSearch(root: ParentNode, value: string) {
  const input = root.querySelector<HTMLInputElement>('input[aria-label="Search sessions"]')!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  return input;
}

function setWindowViewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  setWindowViewport(1440, 900);
});

afterEach(() => {
  closeContextMenu();
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  setWindowViewport(1440, 900);
  vi.useRealTimers();
});

describe('SessionSidebar virtualized long lists', () => {
  it('bounds mounted DOM rows for 1,000 sessions and reaches bottom and back on scroll', () => {
    const { root, scroller } = renderSidebar({ sessions: makeSessions(1000) });

    // Count-based win assertion: never mounts all 1,000 rows in the DOM.
    const initialCount = rows(root).length;
    expect(initialCount).toBeGreaterThan(10);
    expect(initialCount).toBeLessThan(60);
    expect(rowTitles(root)).toContain('Session item 0');
    expect(rowTitles(root)).not.toContain('Session item 999');

    const bottomSpacer = root.querySelector<HTMLElement>('[data-virtual-spacer="bottom"]');
    expect(bottomSpacer).not.toBeNull();
    expect(Number.parseInt(bottomSpacer!.style.height, 10)).toBeGreaterThan(30_000);

    // Scroll smoothly to the bottom: last row mounts, first row unmounts, row count stays bounded.
    setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 46_000 });
    for (let y = 5_000; y <= 45_500; y += 5_000) {
      scrollToY(scroller, y);
      expect(rows(root).length).toBeLessThan(60);
    }
    expect(rowTitles(root)).toContain('Session item 999');
    expect(rowTitles(root)).not.toContain('Session item 0');
    expect(root.querySelector('[data-virtual-spacer="top"]')).not.toBeNull();

    // Scroll back to the top: first row returns, top spacer disappears.
    scrollToY(scroller, 0);
    expect(rowTitles(root)).toContain('Session item 0');
    expect(root.querySelector('[data-virtual-spacer="top"]')).toBeNull();
  });

  it('keeps typical small accounts (<= 50 sessions) unvirtualized with zero spacers', () => {
    const { root } = renderSidebar({ sessions: makeSessions(50) });
    expect(rows(root)).toHaveLength(50);
    expect(root.querySelector('[data-virtual-spacer]')).toBeNull();
  });

  it('jumps and scrolls to an off-screen selected session, including deep-link reveal from a collapsed group', async () => {
    const sessions = makeSessions(500);
    const target = sessions[420];
    const targetKey = `${target.agentId}:${target.id}`;
    const { root, scroller, props } = renderSidebar({ sessions });

    expect(rowTitles(root)).not.toContain(target.title);

    // Selecting an off-screen session (e.g. via Ctrl+K search jump) scrolls it into the mounted window.
    props.selectedSessionKey = targetKey;
    flushSync();
    await tick();

    expect(scroller.scrollTop).toBeGreaterThan(10_000);
    expect(rowTitles(root)).toContain(target.title);
    const selectedBtn = root.querySelector<HTMLButtonElement>('[data-session-row] button[aria-current="true"]');
    expect(selectedBtn?.textContent).toContain(target.title);

    // Also verify deep-link reveal clears search, restores collapsed Sections, and jumps to target.
    typeSearch(root, 'Session item 0');
    expect(rowTitles(root)).toEqual(['Session item 0']);
    props.collapsedGroups = ['section:sessions'];
    flushSync();

    const deeper = sessions[480];
    props.selectedSessionKey = `${deeper.agentId}:${deeper.id}`;
    props.revealSession = { seq: 1, agentId: deeper.agentId, archived: false };
    flushSync();
    await tick();

    expect(rowTitles(root)).toContain(deeper.title);
    expect(props.collapsedGroups).not.toContain('section:sessions');
  });

  it('virtualizes search results and resets cleanly when typing and clearing search', () => {
    const { root, scroller } = renderSidebar({ sessions: makeSessions(600) });
    scrollToY(scroller, 12_000);

    // Typing a broad letter matches all 600 sessions, but mounts only the visible slice.
    const input = typeSearch(root, 'Session');
    expect(scroller.scrollTop).toBe(0);
    expect(rows(root).length).toBeLessThan(60);
    expect(rowTitles(root)).toContain('Session item 0');

    // Scrolling search results reaches the last match.
    setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 27_500 });
    scrollToY(scroller, 27_000);
    expect(rowTitles(root)).toContain('Session item 599');
    expect(rows(root).length).toBeLessThan(60);

    // Narrowing to an exact item finds it immediately.
    typeSearch(root, 'Session item 512');
    expect(rowTitles(root)).toEqual(['Session item 512']);

    // Clearing with Escape restores the grouped virtual list at top.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(rowTitles(root)).toContain('Session item 0');
    expect(rows(root).length).toBeLessThan(60);
  });

  it('collapses and expands date groups, huge expanded project groups, and huge Smart Folders', () => {
    // 1. Date group collapse/expand
    const { root, scroller, props } = renderSidebar({ sessions: makeSessions(300), groupBy: 'updated' });
    // Scroll slightly so the first non-headless date caption is mounted
    scrollToY(scroller, 1_600);
    const captionToggle = root.querySelector<HTMLButtonElement>('[data-group-caption] [data-section-toggle]');
    expect(captionToggle).not.toBeNull();
    const capKey = captionToggle!.closest<HTMLElement>('[data-group-caption]')!.dataset.groupCaption!;
    captionToggle!.click();
    flushSync();
    expect(props.collapsedGroups).toContain(`updated:${capKey}`);
    captionToggle!.click();
    flushSync();
    expect(props.collapsedGroups).not.toContain(`updated:${capKey}`);

    // 2. Project grouping with a huge expanded project (> 60 rows) stays virtualized
    props.groupBy = 'project';
    flushSync();
    const showAll = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Show all'),
    );
    expect(showAll).not.toBeNull();
    showAll!.click();
    flushSync();
    expect(rows(root).length).toBeLessThan(70);
    expect(root.querySelector('[data-virtual-spacer="bottom"]')).not.toBeNull();

    // 3. Open Smart Folder with 250 matching sessions stays virtualized
    const folderSessions = makeSessions(250, (i) => ({ title: `[Check] Run ${i}` }));
    props.sessions = folderSessions;
    props.smartFolders = [
      { id: 'checks', name: 'Checks', titlePrefix: '[Check]', alsoShowInRegular: false, open: true },
    ];
    flushSync();
    expect(rows(root).length).toBeLessThan(60);
    expect(root.querySelector('[data-smart-folder-list="checks"] [data-virtual-spacer="bottom"]')).not.toBeNull();
  });

  it('supports Shift-click pinning, context menus, and inline rename on scrolled-down rows', async () => {
    const sessions = makeSessions(300);
    const { root, scroller, onPinToggle, onRename } = renderSidebar({ sessions });

    // Scroll down to row ~250
    setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 14_000 });
    scrollToY(scroller, 11_200);
    const targetRow = rows(root).find((el) => el.textContent?.includes('Session item 250'));
    expect(targetRow).toBeDefined();

    // Shift-click pins without selecting
    targetRow!
      .querySelector('button')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    flushSync();
    expect(onPinToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-0250' }));

    // Context menu opens on scrolled row and launches inline rename
    targetRow!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }));
    flushSync();
    const renameItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('Rename'),
    );
    expect(renameItem).toBeDefined();
    renameItem!.click();
    flushSync();

    const input = targetRow!.querySelector<HTMLInputElement>('input[aria-label="Session title"]');
    expect(input).not.toBeNull();
    input!.value = 'Renamed deep row';
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();
    await tick();
    expect(onRename).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-0250' }), 'Renamed deep row');
  });

  it('keeps Alt+Arrow project keyboard reordering working alongside virtualization', async () => {
    const { root, onProjectOrderChange } = renderSidebar({
      sessions: makeSessions(200),
      groupBy: 'project',
      projectOrderMode: 'manual',
      projectOrder: ['demo app', 'docs site'],
    });
    const firstHeader = root.querySelector<HTMLElement>('[data-reorder-toggle="demo app"]')!;
    firstHeader.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }),
    );
    flushSync();
    await tick();
    expect(onProjectOrderChange).toHaveBeenCalledWith(['docs site', 'demo app']);
  });

  it('triggers auto-naming (onTitleWanted) only as unnamed rows scroll into view and updates titles live', () => {
    const observed = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe(el: Element) {
          observed.set(el, this.cb);
        }
        disconnect() {
          for (const [el, cb] of observed) if (cb === this.cb) observed.delete(el);
        }
      },
    );

    const sessions = makeSessions(300, (i) =>
      i === 240 ? { title: 'Untitled session', titleWanted: true, titleProvisional: true } : {},
    );
    const { root, scroller, props, onTitleWanted } = renderSidebar({ sessions });

    // Off-screen row 240 is not mounted yet, so no observer or title request fires.
    expect(onTitleWanted).not.toHaveBeenCalled();
    expect(observed.size).toBe(0);

    // Scrolling down to row 240 mounts it and attaches its IntersectionObserver.
    setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 14_000 });
    scrollToY(scroller, 10_800);
    expect(observed.size).toBe(1);
    const [el, cb] = [...observed.entries()][0];
    cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], {} as IntersectionObserver);
    expect(onTitleWanted).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-0240' }));

    // When the generated title arrives, the mounted row updates in place.
    props.sessions = sessions.map((s) =>
      s.id === 'sess-0240' ? { ...s, title: 'Investigate caching headers', titleWanted: false, titleProvisional: false } : s,
    );
    flushSync();
    expect(rowTitles(root)).toContain('Investigate caching headers');
  });

  it('preserves unread badges on agent chips, collapsed headers, and scrolled rows across off-screen sessions', () => {
    const sessions = makeSessions(300, (i) => ({ unread: i === 5 || i === 275 }));
    const { root, scroller } = renderSidebar({ sessions });

    // Agent chips count unread sessions even when off-screen (row 5 is beta, row 275 is beta).
    expect(root.querySelector('[data-agent-chip="agent-beta"] [data-agent-unread]')?.textContent?.trim()).toBe('2');
    expect(root.querySelector('[data-unread="true"]')?.textContent).toContain('Session item 5');

    // Scrolling to row 275 shows its unread badge too.
    setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 14_000 });
    scrollToY(scroller, 12_300);
    expect(root.querySelector('[data-unread="true"]')?.textContent).toContain('Session item 275');
  });

  it('adjusts spacing accurately between compact and comfortable density modes and phone drawer viewport', () => {
    const sessions = makeSessions(300);
    const { root, props } = renderSidebar({ sessions, density: 'comfortable' });
    const comfortableBottom = Number.parseInt(
      root.querySelector<HTMLElement>('[data-virtual-spacer="bottom"]')!.style.height,
      10,
    );

    props.density = 'compact';
    flushSync();
    const compactBottom = Number.parseInt(
      root.querySelector<HTMLElement>('[data-virtual-spacer="bottom"]')!.style.height,
      10,
    );
    // Compact rows are 26px vs 44px comfortable, so total remaining spacer height shrinks substantially.
    expect(compactBottom).toBeLessThan(comfortableBottom * 0.7);
    expect(rows(root).length).toBeLessThan(65);

    // Phone / narrow drawer viewport (narrow window + coarse pointer, hidden drawer clientHeight = 0)
    const changeListeners: Array<() => void> = [];
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('coarse'),
      media: query,
      addEventListener: (_: string, fn: () => void) => changeListeners.push(fn),
      removeEventListener: () => {},
    }));
    props.onSearchMessages = vi.fn();
    setWindowViewport(412, 915);
    expect(root.querySelector('[data-search-everything]')).not.toBeNull();
    expect(rows(root).length).toBeLessThan(60);
  });

  it('syncs scrollTop when a lower project expands into virtualization and tracks stepped selection down and up', async () => {
    const sessions = makeSessions(300);
    const { root, scroller, props } = renderSidebar({ sessions, groupBy: 'project' });
    // Scroll down while unvirtualized (preview lists are short), then expand a huge project.
    setScrollerMetrics(scroller, { clientHeight: 600, scrollHeight: 10_000 });
    scroller.scrollTop = 2_400;
    scroller.dispatchEvent(new Event('scroll'));
    flushSync();
    const showAll = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Show all'),
    );
    expect(showAll).not.toBeNull();
    showAll!.click();
    flushSync();
    await tick();
    expect(rows(root).length).toBeLessThan(70);

    // Switch back to flat date grouping and step selection downward past the initial window, then back up.
    props.groupBy = 'updated';
    flushSync();
    for (const idx of [0, 35, 95, 180, 12]) {
      const target = sessions[idx];
      props.selectedSessionKey = `${target.agentId}:${target.id}`;
      flushSync();
      await tick();
      const selectedBtn = root.querySelector<HTMLButtonElement>('[data-session-row] button[aria-current="true"]');
      expect(selectedBtn?.textContent).toContain(target.title);
      expect(rows(root).length).toBeLessThan(60);
    }
  });
});
