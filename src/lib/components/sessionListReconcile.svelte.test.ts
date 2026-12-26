// @vitest-environment jsdom
/**
 * Mounted sidebar tests proving that reconciling an unchanged session list skips
 * reactive re-grouping (`organizeSessions`) and DOM mutations, while 1-row updates,
 * every `SessionSummary` field change, unknown future fields, and order/add/delete
 * changes all invalidate cleanly.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

let organizeCalls = 0;
let indicatorCalls = 0;

vi.mock('../sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sessions')>();
  return {
    ...actual,
    organizeSessions: (...args: Parameters<typeof actual.organizeSessions>) => {
      organizeCalls += 1;
      return actual.organizeSessions(...args);
    },
  };
});

vi.mock('../sessionStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sessionStatus')>();
  return {
    ...actual,
    resolveSessionIndicator: (...args: Parameters<typeof actual.resolveSessionIndicator>) => {
      indicatorCalls += 1;
      return actual.resolveSessionIndicator(...args);
    },
  };
});

import { mergeSessionList, reconcileSessions, type SessionListContext } from '../sessionList';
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

const BASE_TIME = 1_700_000_000;

function makeSession(i: number, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: `session-${i}`,
    title: `Demo session ${i}`,
    preview: `Preview text ${i}`,
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    projectInferred: false,
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    gitRepoRoot: '/workspace/demo-app',
    model: 'model-alpha',
    provider: 'provider-one',
    reasoningEffort: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: BASE_TIME - i * 120,
    updatedAt: BASE_TIME - i * 60,
    messageCount: 4 + i,
    source: 'api_server',
    titleOrigin: 'gateway',
    titleSource: 'llm',
    ...overrides,
  };
}

function cloneList(list: readonly SessionSummary[]): SessionSummary[] {
  return list.map((s) => JSON.parse(JSON.stringify(s)) as SessionSummary);
}

function listCtx(): SessionListContext {
  return {
    requestedAtMs: 1000,
    isLive: () => false,
    createdAtMs: new Map(),
    reviewTitle: (_, fresh) => fresh,
  };
}

const mounted: Array<Record<string, unknown>> = [];

function mountSidebar(initial: SessionSummary[]) {
  let sessions = $state.raw<SessionSummary[]>(initial);
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(SessionSidebar as never, {
      target,
      props: {
        hosts: HOSTS,
        agents: AGENTS,
        projects: PROJECTS,
        get sessions() {
          return sessions;
        },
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
      },
    } as never),
  );
  flushSync();
  return {
    root: target,
    getSessions: () => sessions,
    refresh: (fresh: SessionSummary[]) => {
      sessions = mergeSessionList(sessions, fresh, listCtx());
      flushSync();
    },
    reconcile: (fresh: SessionSummary[]) => {
      sessions = reconcileSessions(sessions, fresh);
      flushSync();
    },
  };
}

afterEach(() => {
  for (const component of mounted.splice(0)) void unmount(component);
  document.body.innerHTML = '';
  organizeCalls = 0;
  indicatorCalls = 0;
});

describe('SessionSidebar reconciliation on list refresh', () => {
  it('triggers 0 organizeSessions calls, 0 row status recomputes and 0 DOM mutations on identical refreshes', () => {
    const initial = Array.from({ length: 20 }, (_, i) => makeSession(i));
    const { root, getSessions, refresh } = mountSidebar(initial);
    expect(organizeCalls).toBe(1);
    expect(indicatorCalls).toBe(20);

    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });

    organizeCalls = 0;
    indicatorCalls = 0;
    const beforeRef = getSessions();
    for (let i = 0; i < 5; i += 1) {
      refresh(cloneList(initial));
    }
    mutations.push(...observer.takeRecords());
    observer.disconnect();

    expect(getSessions()).toBe(beforeRef);
    expect(organizeCalls).toBe(0);
    expect(indicatorCalls).toBe(0);
    expect(mutations).toHaveLength(0);
  });

  it('re-renders only the 1 changed row when 1 of 20 sessions updates', () => {
    const initial = Array.from({ length: 20 }, (_, i) => makeSession(i));
    const { root, getSessions, refresh } = mountSidebar(initial);
    const priorRef = getSessions();

    organizeCalls = 0;
    indicatorCalls = 0;

    const incoming = cloneList(initial);
    incoming[7] = { ...incoming[7], title: 'Renamed row seven', unread: true };
    refresh(incoming);

    expect(getSessions()).not.toBe(priorRef);
    expect(organizeCalls).toBe(1);
    // Only the 1 changed row recomputed its indicator; the 19 unchanged rows kept exact references.
    expect(indicatorCalls).toBe(1);
    for (let i = 0; i < 20; i += 1) {
      if (i === 7) expect(getSessions()[i]).not.toBe(priorRef[i]);
      else expect(getSessions()[i]).toBe(priorRef[i]);
    }
    expect(root.textContent).toContain('Renamed row seven');
  });

  it('invalidates and updates on every SessionSummary field change and unknown future fields', () => {
    const base = makeSession(0, {
      titlePending: false,
      titleProvisional: false,
      titleWanted: false,
      activity: 'thinking',
      activityTool: 'search',
      failure: 'failed',
      awaiting: undefined,
      unread: false,
      localOnly: false,
    });
    const mutations: Array<[string, Record<string, unknown>]> = [
      ['id', { id: 'session-99' }],
      ['title', { title: 'Updated title' }],
      ['preview', { preview: 'Updated preview' }],
      ['hostId', { hostId: 'host-remote' }],
      ['agentId', { agentId: 'agent-beta' }],
      ['agentName', { agentName: 'Beta' }],
      ['agentColor', { agentColor: '#10b981' }],
      ['projectName', { projectName: 'Docs Site' }],
      ['projectInferred', { projectInferred: true }],
      ['cwd', { cwd: '/workspace/docs-site' }],
      ['gitBranch', { gitBranch: 'feature/reconcile' }],
      ['gitRepoRoot', { gitRepoRoot: '/workspace/docs-site' }],
      ['model', { model: 'model-beta' }],
      ['provider', { provider: 'provider-two' }],
      ['reasoningEffort', { reasoningEffort: 'high' }],
      ['status', { status: 'running' }],
      ['pinned', { pinned: true }],
      ['archived', { archived: true }],
      ['createdAt', { createdAt: BASE_TIME + 1 }],
      ['updatedAt', { updatedAt: BASE_TIME + 10 }],
      ['messageCount', { messageCount: 99 }],
      ['source', { source: 'cron' }],
      ['titleOrigin', { titleOrigin: 'preview' }],
      ['titleSource', { titleSource: 'user' }],
      ['titlePending', { titlePending: true }],
      ['titleProvisional', { titleProvisional: true }],
      ['titleWanted', { titleWanted: true }],
      ['activity', { activity: 'tool' }],
      ['activityTool', { activityTool: 'terminal' }],
      ['failure', { failure: 'interrupted' }],
      ['awaiting', { awaiting: 'answer' }],
      ['unread', { unread: true }],
      ['localOnly', { localOnly: true }],
      ['unknownFuturePrimitive', { futureFlag: true }],
      ['unknownFutureNested', { futureMeta: { tags: ['alpha'] } }],
    ];

    // Keep a second regular session alongside `base` so toggling `pinned`, `archived` or `source`
    // still leaves the regular section mounted and triggers `organizeSessions`.
    const anchor = makeSession(1, { title: 'Anchor chat' });
    const { getSessions, reconcile } = mountSidebar([{ ...base }, { ...anchor }]);

    for (const [label, patch] of mutations) {
      reconcile([{ ...base }, { ...anchor }]);
      const beforeArr = getSessions();
      const beforeRow = beforeArr[0];
      const beforeAnchor = beforeArr[1];
      organizeCalls = 0;

      const next = { ...base, ...patch } as SessionSummary;
      reconcile([next, { ...anchor }]);

      expect(getSessions(), `array invalidated for ${label}`).not.toBe(beforeArr);
      expect(getSessions()[0], `row invalidated for ${label}`).not.toBe(beforeRow);
      expect(getSessions()[1], `unchanged sibling preserved for ${label}`).toBe(beforeAnchor);
      expect(organizeCalls, `organizeSessions ran for ${label}`).toBe(1);
    }
  });

  it('updates DOM and runs organizeSessions on order, add and delete changes', () => {
    const first = makeSession(0, { title: 'First chat' });
    const second = makeSession(1, { title: 'Second chat' });
    const { root, getSessions, refresh } = mountSidebar([first, second]);

    // Reorder (swap array positions)
    organizeCalls = 0;
    const beforeReorder = getSessions();
    refresh(cloneList([second, first]));
    expect(getSessions()).not.toBe(beforeReorder);
    expect(organizeCalls).toBe(1);
    expect(getSessions()[0]).toBe(beforeReorder[1]);
    expect(getSessions()[1]).toBe(beforeReorder[0]);

    // Add a third session
    organizeCalls = 0;
    const third = makeSession(2, { title: 'Third chat' });
    refresh([...cloneList(getSessions()), third]);
    expect(organizeCalls).toBe(1);
    expect(root.querySelectorAll('[data-session-row]')).toHaveLength(3);
    expect(root.textContent).toContain('Third chat');

    // Delete the first session
    organizeCalls = 0;
    refresh(cloneList(getSessions()).filter((s) => s.id !== 'session-0'));
    expect(organizeCalls).toBe(1);
    expect(root.querySelectorAll('[data-session-row]')).toHaveLength(2);
    expect(root.textContent).not.toContain('First chat');
  });
});
