// @vitest-environment jsdom
/**
 * Unread count badge on the sidebar's agent filter pills (`[data-agent-chip]`).
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentConfig, HostConfig, ProjectConfig, SessionSummary } from '../types';
import SessionSidebar from './SessionSidebar.svelte';

const ONE_HOST: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];
const TWO_HOSTS: HostConfig[] = [
  ...ONE_HOST,
  { id: 'host-remote', name: 'Remote Host', baseUrl: 'https://remote.example.test:8642', secretRef: 'iris:host:host-remote' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: null, name: 'Gamma', color: '#f59e0b', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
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

function renderSidebar(overrides: Record<string, unknown> = {}) {
  const props = $state<Record<string, unknown>>({
    hosts: ONE_HOST,
    agents: AGENTS.slice(0, 2),
    projects: PROJECTS,
    sessions: [],
    errors: [],
    loading: false,
    selectedSessionKey: null,
    hostFilter: null,
    groupBy: 'updated',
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
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(SessionSidebar as never, { target, props } as never));
  flushSync();
  return { root: target, props };
}

const chip = (root: ParentNode, id: string) =>
  root.querySelector<HTMLButtonElement>(`[data-agent-chip="${id}"]`)!;
const badge = (root: ParentNode, id: string) =>
  chip(root, id).querySelector<HTMLElement>('[data-agent-unread]');

function click(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  flushSync();
}

afterEach(() => {
  for (const component of mounted.splice(0)) void unmount(component);
  document.body.innerHTML = '';
});

describe('agent chip unread badge', () => {
  it('shows the count on pills with unread sessions and omits it when unread is zero', () => {
    const { root } = renderSidebar({
      sessions: [
        session({ id: 's1', agentId: 'agent-alpha', unread: true }),
        session({ id: 's2', agentId: 'agent-alpha', unread: true }),
        session({ id: 's3', agentId: 'agent-beta', agentName: 'Beta', unread: false }),
      ],
    });

    const alphaBadge = badge(root, 'agent-alpha');
    expect(alphaBadge).not.toBeNull();
    expect(alphaBadge!.dataset.agentUnread).toBe('2');
    expect(alphaBadge!.textContent?.trim()).toBe('2');
    expect(alphaBadge!.getAttribute('aria-hidden')).toBe('true');

    expect(badge(root, 'agent-beta')).toBeNull();
    expect(chip(root, 'agent-alpha').title).toBe('Alpha · 2 unread');
    expect(chip(root, 'agent-alpha').getAttribute('aria-label')).toBe('Alpha · 2 unread');
    expect(chip(root, 'agent-beta').title).toBe('');
    expect(chip(root, 'agent-beta').getAttribute('aria-label')).toBeNull();
  });

  it('caps the displayed badge text at 99+ while preserving the exact count in data and accessible labels', () => {
    const many = Array.from({ length: 105 }, (_, i) =>
      session({ id: `s-${i}`, agentId: 'agent-alpha', unread: true }),
    );
    const { root } = renderSidebar({ sessions: many });

    const alphaBadge = badge(root, 'agent-alpha')!;
    expect(alphaBadge.dataset.agentUnread).toBe('105');
    expect(alphaBadge.textContent?.trim()).toBe('99+');
    expect(chip(root, 'agent-alpha').title).toBe('Alpha · 105 unread');
    expect(chip(root, 'agent-alpha').getAttribute('aria-label')).toBe('Alpha · 105 unread');
  });

  it('stays visible on non-selected agents while filtered to another agent or searching', () => {
    const { root } = renderSidebar({
      sessions: [
        session({ id: 's1', title: 'Alpha work', agentId: 'agent-alpha', unread: true }),
        session({ id: 's2', title: 'Beta alert', agentId: 'agent-beta', agentName: 'Beta', unread: true }),
        session({ id: 's3', title: 'Beta report', agentId: 'agent-beta', agentName: 'Beta', unread: true }),
      ],
    });

    // Filter to Alpha: Alpha is active, Beta keeps its unread badge.
    click(chip(root, 'agent-alpha'));
    expect(chip(root, 'agent-alpha').getAttribute('aria-pressed')).toBe('true');
    expect(chip(root, 'agent-alpha').className).toContain('iris-pill-active');
    expect(badge(root, 'agent-alpha')?.textContent?.trim()).toBe('1');
    expect(badge(root, 'agent-beta')?.textContent?.trim()).toBe('2');

    // Type a search query that matches nothing: badges remain intact.
    const search = root.querySelector<HTMLInputElement>('input[aria-label="Search sessions"]')!;
    search.value = 'unmatched-term';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(badge(root, 'agent-alpha')?.textContent?.trim()).toBe('1');
    expect(badge(root, 'agent-beta')?.textContent?.trim()).toBe('2');
  });

  it('clears immediately when unread sessions are marked read or opened', () => {
    const first = session({ id: 's1', agentId: 'agent-alpha', unread: true });
    const second = session({ id: 's2', agentId: 'agent-alpha', unread: true });
    const { root, props } = renderSidebar({ sessions: [first, second] });

    expect(badge(root, 'agent-alpha')?.dataset.agentUnread).toBe('2');

    // Opening or marking one session read decrements immediately.
    props.sessions = [{ ...first, unread: false }, second];
    flushSync();
    expect(badge(root, 'agent-alpha')?.dataset.agentUnread).toBe('1');
    expect(chip(root, 'agent-alpha').title).toBe('Alpha · 1 unread');

    // Clearing the last unread session removes the badge and resets tooltip/aria-label.
    props.sessions = [{ ...first, unread: false }, { ...second, unread: false }];
    flushSync();
    expect(badge(root, 'agent-alpha')).toBeNull();
    expect(chip(root, 'agent-alpha').title).toBe('');
    expect(chip(root, 'agent-alpha').getAttribute('aria-label')).toBeNull();
  });

  it('includes the host name in title and aria-label when multiple hosts are shown', () => {
    const { root } = renderSidebar({
      hosts: TWO_HOSTS,
      agents: AGENTS,
      sessions: [
        session({ id: 's1', hostId: 'host-local', agentId: 'agent-alpha', unread: true }),
        session({ id: 's2', hostId: 'host-remote', agentId: 'agent-gamma', agentName: 'Gamma', unread: true }),
        session({ id: 's3', hostId: 'host-remote', agentId: 'agent-gamma', agentName: 'Gamma', unread: true }),
      ],
    });

    expect(chip(root, 'agent-alpha').title).toBe('Alpha on Local Host · 1 unread');
    expect(chip(root, 'agent-alpha').getAttribute('aria-label')).toBe('Alpha on Local Host · 1 unread');
    expect(chip(root, 'agent-beta').title).toBe('Beta on Local Host');
    expect(chip(root, 'agent-beta').getAttribute('aria-label')).toBeNull();
    expect(chip(root, 'agent-gamma').title).toBe('Gamma on Remote Host · 2 unread');
    expect(chip(root, 'agent-gamma').getAttribute('aria-label')).toBe('Gamma on Remote Host · 2 unread');
  });

  it('respects the sidebar archived and automated session filters', () => {
    const { root } = renderSidebar({
      sessions: [
        session({ id: 's1', agentId: 'agent-alpha', archived: true, unread: true }),
        session({ id: 's2', agentId: 'agent-beta', agentName: 'Beta', source: 'cron', unread: true }),
      ],
    });

    // Both are hidden by default.
    expect(badge(root, 'agent-alpha')).toBeNull();
    expect(badge(root, 'agent-beta')).toBeNull();

    // Open the sidebar view menu and enable Archived and Bot and cron sessions.
    const viewMenuBtn = root.querySelector<HTMLButtonElement>('button[aria-label="Grouping, ordering and filters"]')!;
    click(viewMenuBtn);

    const archivedToggle = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')]
      .find((el) => el.textContent?.includes('Archived'))!;
    click(archivedToggle);
    expect(badge(root, 'agent-alpha')?.dataset.agentUnread).toBe('1');
    expect(badge(root, 'agent-beta')).toBeNull();

    const automatedToggle = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')]
      .find((el) => el.textContent?.includes('Bot and cron sessions'))!;
    click(automatedToggle);
    expect(badge(root, 'agent-beta')?.dataset.agentUnread).toBe('1');
  });
});
