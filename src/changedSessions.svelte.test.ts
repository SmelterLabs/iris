// @vitest-environment jsdom
/** Targeted sessions.changed handling in the mounted app: call counts and edge cases. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import type { AppBootstrap, GatewayPendingApproval, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const bootstrap: AppBootstrap = {
  appVersion: '0.5.0',
  buildSha: 'test',
  buildDate: '2026-01-01',
  configPath: '/tmp/iris/config.json',
  config: {
    version: 1,
    hosts: [
      { id: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'env:A' },
      { id: 'host-remote', name: 'Remote', baseUrl: 'https://remote.example:8642', secretRef: 'env:B' },
    ],
    agents: [
      { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
      { id: 'agent-beta', hostId: 'host-local', profile: 'p1', name: 'Beta', color: '#10b981', defaultProject: null },
      { id: 'agent-remote', hostId: 'host-remote', profile: null, name: 'Remote', color: '#f59e0b', defaultProject: null },
    ],
    projects: [],
    ui: {
      groupBy: 'project',
      orderBy: 'updated',
      orderDirection: 'desc',
      density: 'comfortable',
      projectOrder: [],
    },
  },
};

function makeSession(over: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    title: over.id,
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'app',
    projectInferred: false,
    cwd: '/workspace/monorepo/packages/app',
    gitBranch: 'main',
    gitRepoRoot: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 100,
    updatedAt: 200,
    messageCount: 4,
    source: 'tui',
    titleOrigin: 'gateway',
    titleSource: 'llm',
    ...over,
  };
}

const approval = (agentId: string, hostId: string, sessionId: string, requestId: string): GatewayPendingApproval => ({
  agentId,
  hostId,
  sessionId,
  requestId,
  runId: null,
  executionGeneration: 1,
  tool: 'terminal',
  command: `cmd ${requestId}`,
  description: null,
  reason: null,
  choices: ['once', 'deny'],
});

let app: ReturnType<typeof mount>;
let pushSessionsChanged: (event: ipc.GatewayPushEvent) => void;
let store: Map<string, SessionSummary>;
let approvalsByAgent: Map<string, GatewayPendingApproval[]>;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

function sidebarTitles(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-session-row]')].map(
    (el) => el.textContent?.trim() ?? '',
  );
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  store = new Map([
    ['agent-alpha:s-open', makeSession({ id: 's-open', title: 'Open Chat', updatedAt: 300, messageCount: 4 })],
    ['agent-alpha:s-other', makeSession({ id: 's-other', title: 'Other Chat', updatedAt: 250, messageCount: 4 })],
    ['agent-beta:s-beta', makeSession({ id: 's-beta', title: 'Beta Chat', agentId: 'agent-beta', agentName: 'Beta', updatedAt: 220 })],
    ['agent-remote:s-rem', makeSession({ id: 's-rem', title: 'Remote Chat', hostId: 'host-remote', agentId: 'agent-remote', agentName: 'Remote', updatedAt: 210 })],
  ]);
  approvalsByAgent = new Map([
    ['agent-remote', [approval('agent-remote', 'host-remote', 's-rem', 'req-remote')]],
  ]);

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(bootstrap);
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([
    { hostId: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', online: true, status: 'online', version: '1.0', gatewayState: 'ready', activeRuns: 0, latencyMs: 1, hasSecret: true, error: null },
    { hostId: 'host-remote', name: 'Remote', baseUrl: 'https://remote.example:8642', online: true, status: 'online', version: '1.0', gatewayState: 'ready', activeRuns: 0, latencyMs: 5, hasSecret: true, error: null },
  ]);
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({
    sessions: [...store.values()],
    errors: [],
  }));
  vi.mocked(ipc.getSession).mockImplementation(async (agentId, sessionId) => {
    const found = store.get(`${agentId}:${sessionId}`);
    if (!found) throw new Error(`gateway refused: Session not found (/api/sessions/${sessionId})`);
    return found;
  });
  vi.mocked(ipc.listPendingApprovals).mockImplementation(async (agentIds) => {
    if (!agentIds) return [...approvalsByAgent.values()].flat();
    return agentIds.flatMap((id) => approvalsByAgent.get(id) ?? []);
  });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({ data: [{ id: 1, role: 'user', content: 'Hi' }] });
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listRunningSessions).mockResolvedValue([]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [], errors: [] });
  vi.mocked(ipc.listenSessionsChanged).mockImplementation(async (fn) => {
    pushSessionsChanged = fn;
    return () => {};
  });

  app = mount(App, { target: document.body });
  await settle(50);
  // Open the first chat so we can test both other-chat and open-chat updates.
  const openBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-session-row] button')]
    .find((b) => b.textContent?.includes('Open Chat'));
  openBtn?.click();
  await settle(50);

  vi.mocked(ipc.listAllSessions).mockClear();
  vi.mocked(ipc.getHostsHealth).mockClear();
  vi.mocked(ipc.getSession).mockClear();
  vi.mocked(ipc.listPendingApprovals).mockClear();
  vi.mocked(ipc.getSessionMessages).mockClear();
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('refreshes only the single changed session, keeps project placement, and merges scoped approvals', async () => {
  // Simulate Hermes GET /api/sessions/{id} probing git_repo_root to a parent repo while cwd is unchanged.
  store.set(
    'agent-alpha:s-other',
    makeSession({
      id: 's-other',
      title: 'Other Chat',
      cwd: '/workspace/monorepo/packages/app',
      gitRepoRoot: '/workspace/monorepo',
      projectName: 'monorepo',
      updatedAt: 500,
      messageCount: 6,
    }),
  );
  approvalsByAgent.set('agent-alpha', [approval('agent-alpha', 'host-local', 's-other', 'req-alpha')]);

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'], deleted_ids: [], full_refresh: false }],
  });
  await settle(300);

  // Hold the win by exact call counts: zero full-list reloads, zero health checks, one getSession.
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(ipc.getHostsHealth).toHaveBeenCalledTimes(0);
  expect(ipc.getSession).toHaveBeenCalledTimes(1);
  expect(ipc.getSession).toHaveBeenCalledWith('agent-alpha', 's-other');
  // Approvals are refreshed for ONLY the changed agent and merged with existing remote approvals.
  expect(ipc.listPendingApprovals).toHaveBeenCalledTimes(1);
  expect(ipc.listPendingApprovals).toHaveBeenCalledWith(['agent-alpha']);
  expect(document.body.textContent).toContain('2 Approvals Pending');
  // Project placement did not jump from `app` to `monorepo`.
  expect(document.body.textContent).not.toContain('monorepo');
});

it('reloads the open chat transcript when the open session changes without reloading the full list', async () => {
  store.set(
    'agent-alpha:s-open',
    makeSession({ id: 's-open', title: 'Open Chat', updatedAt: 600, messageCount: 6 }),
  );

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-open'], deleted_ids: [], full_refresh: false }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(ipc.getSession).toHaveBeenCalledTimes(1);
  expect(ipc.getSessionMessages).toHaveBeenCalledTimes(1);
});

it('inserts newly created chats and drops deleted chats without a full list reload', async () => {
  store.set(
    'agent-alpha:s-new',
    makeSession({ id: 's-new', title: 'Brand New Chat', updatedAt: 700, messageCount: 2 }),
  );
  store.set(
    'agent-alpha:s-sub',
    makeSession({ id: 's-sub', title: 'Internal Worker', source: 'subagent', updatedAt: 701, messageCount: 1 }),
  );

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-new', 's-sub'], deleted_ids: ['s-other'], full_refresh: false }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(ipc.getSession).toHaveBeenCalledTimes(2);
  const titles = sidebarTitles().join(' | ');
  expect(titles).toContain('Brand New Chat');
  expect(titles).not.toContain('Internal Worker');
  expect(titles).not.toContain('Other Chat');
});

it('removes a session on 404 without triggering a full list reload', async () => {
  store.delete('agent-alpha:s-other');
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'], full_refresh: false }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(sidebarTitles().join(' | ')).not.toContain('Other Chat');
});

it('falls back to a full refresh on bulk changes, full_refresh, legacy payload, seq gap, and reconnect', async () => {
  // 1. Legacy empty payload (older gateway)
  pushSessionsChanged({ hostId: 'host-local', type: 'sessions.changed' });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(1);

  // 2. Bulk (> 8 changed ids)
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(2);

  // 3. Per-profile full_refresh: true
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, full_refresh: true }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(3);

  // 4. Sequence gap (1 -> 3)
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(3);
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 3, session_ids: ['s-other'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(4);

  // 5. host.reconnected
  pushSessionsChanged({ hostId: 'host-local', type: 'host.reconnected' });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(5);
});
