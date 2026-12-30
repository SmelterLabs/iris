// @vitest-environment jsdom
/**
 * Sidebar session-row activity marks: S2 orbiting sub-agent count, `>_` background tasks,
 * and portaled T1 `.iris-float` hover/focus tooltips.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarSubagentSummary } from '../sidebarActivity';
import type { AgentConfig, HostConfig, ProjectConfig, SessionSummary } from '../types';
import SessionSidebar from './SessionSidebar.svelte';
import SidebarSessionRow from './SidebarSessionRow.svelte';

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [{ id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' }];

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: 'Refactor checkout state machine',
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

const MIXED_SUMMARY: SidebarSubagentSummary = {
  total: 4,
  models: [
    { name: 'Gemini 4 Neon', count: 3, tintId: 'gemini' },
    { name: 'Opus 5.6', count: 1, tintId: 'claude' },
  ],
};

const mounted: Array<Record<string, unknown>> = [];

function renderRow(props: {
  session?: SessionSummary;
  selected?: boolean;
  backgroundTasks?: number;
  subagentSummary?: SidebarSubagentSummary | null;
} = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(SidebarSessionRow as never, {
      target,
      props: {
        session: props.session ?? session(),
        selected: props.selected ?? false,
        busy: false,
        density: 'compact',
        showAgent: false,
        showProject: false,
        backgroundTasks: props.backgroundTasks ?? 0,
        subagentSummary: props.subagentSummary ?? null,
        renaming: false,
        onSelect: () => {},
        onPinToggle: () => {},
        onOpenMenu: () => {},
        onCommitRename: () => {},
        onCancelRename: () => {},
      },
    } as never),
  );
  flushSync();
  return target;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  while (mounted.length > 0) {
    await unmount(mounted.pop() as never);
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('SidebarSessionRow activity marks and T1 hover tooltips', () => {
  it('renders no sub-agent mark on an idle row', () => {
    const root = renderRow();
    expect(root.querySelector('[data-session-subagents]')).toBeNull();
    expect(root.querySelector('[data-session-tasks]')).toBeNull();
    expect(document.querySelector('[data-sidebar-activity-tooltip]')).toBeNull();
  });

  it('renders the S2 orbiting mark beside >_ and opens the portaled T1 tooltip on hover', async () => {
    const root = renderRow({
      selected: true,
      backgroundTasks: 1,
      subagentSummary: MIXED_SUMMARY,
    });

    const tasksMark = root.querySelector<HTMLElement>('[data-session-tasks="1"]');
    const subMark = root.querySelector<HTMLElement>('[data-session-subagents="4"]');
    expect(tasksMark).not.toBeNull();
    expect(subMark).not.toBeNull();
    expect(tasksMark?.getAttribute('title')).toBeNull();
    expect(subMark?.getAttribute('aria-label')).toBe('4 subagents running');
    expect(subMark?.textContent?.trim()).toBe('4');
    expect(subMark?.querySelector('.iris-subagent-orbit')).not.toBeNull();

    // Hovering waits ~150ms before opening the portaled tooltip directly under document.body.
    subMark!.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
    flushSync();
    expect(document.querySelector('[data-sidebar-activity-tooltip]')).toBeNull();

    await vi.advanceTimersByTimeAsync(160);
    await tick();
    flushSync();

    const tip = document.querySelector<HTMLElement>('[data-sidebar-activity-tooltip="subagents"]');
    expect(tip).not.toBeNull();
    expect(tip?.parentElement).toBe(document.body);
    expect(tip?.classList.contains('iris-float')).toBe(true);
    expect(tip?.textContent).toContain('4 subagents running');
    expect(tip?.textContent).toContain('3 × Gemini 4 Neon');
    expect(tip?.textContent).toContain('1 × Opus 5.6');
    expect(tip?.querySelector('[data-model-tint="gemini"]')).not.toBeNull();
    expect(tip?.querySelector('[data-model-tint="claude"]')).not.toBeNull();
    expect(subMark?.getAttribute('aria-describedby')).toBe(tip?.id);

    // Leaving closes and removes the portal node.
    subMark!.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
    flushSync();
    expect(document.querySelector('[data-sidebar-activity-tooltip]')).toBeNull();
  });

  it('opens the T1 background-task tooltip on hover and closes on Escape', async () => {
    const root = renderRow({ backgroundTasks: 2 });
    const tasksMark = root.querySelector<HTMLElement>('[data-session-tasks="2"]')!;

    tasksMark.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(160);
    await tick();
    flushSync();

    const tip = document.querySelector<HTMLElement>('[data-sidebar-activity-tooltip="tasks"]');
    expect(tip).not.toBeNull();
    expect(tip?.textContent?.trim()).toBe('2 background tasks running');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(document.querySelector('[data-sidebar-activity-tooltip]')).toBeNull();
  });

  it('stays open when an unrelated pane scrolls and closes when an ancestor scrolls', async () => {
    const root = renderRow({ backgroundTasks: 1, subagentSummary: MIXED_SUMMARY });
    const siblingChat = document.createElement('div');
    document.body.appendChild(siblingChat);

    const subMark = root.querySelector<HTMLElement>('[data-session-subagents="4"]')!;
    subMark.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(160);
    await tick();
    flushSync();

    expect(document.querySelector('[data-sidebar-activity-tooltip="subagents"]')).not.toBeNull();

    // Scrolling an unrelated sibling (e.g. a streaming chat transcript) keeps the tooltip open.
    siblingChat.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(document.querySelector('[data-sidebar-activity-tooltip="subagents"]')).not.toBeNull();

    // Scrolling an ancestor containing the hovered mark closes the tooltip.
    root.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(document.querySelector('[data-sidebar-activity-tooltip="subagents"]')).toBeNull();
  });

  it('adds no extra tab stops and mirrors activity summary onto the row button description', () => {
    const root = renderRow({ backgroundTasks: 1, subagentSummary: MIXED_SUMMARY });
    const tasksMark = root.querySelector<HTMLElement>('[data-session-tasks="1"]')!;
    const subMark = root.querySelector<HTMLElement>('[data-session-subagents="4"]')!;

    expect(tasksMark.tagName).toBe('SPAN');
    expect(tasksMark.getAttribute('tabindex')).toBeNull();
    expect(subMark.tagName).toBe('SPAN');
    expect(subMark.getAttribute('tabindex')).toBeNull();

    const rowBtn = root.querySelector<HTMLButtonElement>('[data-session-row] > button')!;
    const descId = rowBtn.getAttribute('aria-describedby');
    expect(descId).toBeTruthy();
    const descEl = descId ? document.getElementById(descId) : null;
    expect(descEl?.textContent).toBe(
      'Background task running. 4 subagents running (3 × Gemini 4 Neon, 1 × Opus 5.6)',
    );
  });
});

describe('SessionSidebar subagentSummary wiring', () => {
  it('passes active sub-agent summaries into matching sidebar session rows', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const active = session({ id: 'session-active', title: 'Hunt runtime wins' });
    const idle = session({ id: 'session-idle', title: 'Update copy' });

    mounted.push(
      mount(SessionSidebar as never, {
        target,
        props: {
          hosts: HOSTS,
          agents: AGENTS,
          projects: PROJECTS,
          sessions: [active, idle],
          errors: [],
          loading: false,
          selectedSessionKey: 'agent-alpha:session-active',
          hostFilter: null,
          groupBy: 'project',
          orderBy: 'updated',
          orderDirection: 'desc',
          density: 'compact',
          projectOrder: [],
          collapsedGroups: [],
          subagentSummary: (s: SessionSummary) =>
            s.id === 'session-active' ? MIXED_SUMMARY : null,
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
        },
      } as never),
    );
    flushSync();

    const rows = [...target.querySelectorAll<HTMLElement>('[data-session-row]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('[data-session-subagents="4"]')).not.toBeNull();
    expect(rows[1].querySelector('[data-session-subagents]')).toBeNull();
  });
});
