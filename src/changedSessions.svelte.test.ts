// @vitest-environment jsdom
/** Targeted sessions.changed handling in the mounted app: call counts and edge cases. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import * as workspaceIpc from './lib/settings/workspaceIpc';
import type { AppBootstrap, GatewayPendingApproval, IrisConfig, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });
vi.mock('./lib/settings/workspaceIpc', { spy: true });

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
let pushConfigChanged: (config: IrisConfig) => void;
let store: Map<string, SessionSummary>;
let approvalsByAgent: Map<string, GatewayPendingApproval[]>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
  vi.mocked(ipc.listAllSessions).mockImplementation(async (_opts, hostId) => {
    const hostAgents = bootstrap.config.agents
      .filter((a) => !hostId || a.hostId === hostId)
      .map((a) => a.id);
    return {
      sessions: [...store.values()].filter((s) => !hostId || s.hostId === hostId),
      errors: [],
      approvals: hostAgents.flatMap((id) => approvalsByAgent.get(id) ?? []),
    };
  });
  vi.mocked(ipc.getSession).mockImplementation(async (agentId, sessionId) => {
    const found = store.get(`${agentId}:${sessionId}`);
    if (!found) throw new Error(`gateway refused: Session not found (/api/sessions/${sessionId})`);
    return found;
  });
  vi.mocked(ipc.listPendingApprovals).mockImplementation(async (agentIds) => {
    const approvals = !agentIds
      ? [...approvalsByAgent.values()].flat()
      : agentIds.flatMap((id) => approvalsByAgent.get(id) ?? []);
    return { approvals, coverage: [] };
  });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({ data: [{ id: 1, role: 'user', content: 'Hi' }] });
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listRunningSessions).mockResolvedValue([]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [], errors: [] });
  vi.mocked(ipc.listenSessionsChanged).mockImplementation(async (fn) => {
    pushSessionsChanged = fn;
    return () => {};
  });
  vi.mocked(workspaceIpc.listenConfigChanged).mockImplementation(async (fn) => {
    pushConfigChanged = fn;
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
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(2);

  // 2. Bulk (> 8 changed ids)
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(4);

  // 3. Per-profile full_refresh: true
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, full_refresh: true }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(6);

  // 4. Sequence gap (1 -> 3)
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(6);
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 3, session_ids: ['s-other'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(8);

  // 5. host.reconnected
  pushSessionsChanged({ hostId: 'host-local', type: 'host.reconnected' });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(10);
});

it('isolates sequence tracking per host across multi-host pushes without clobbering', async () => {
  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'Local v1', titleSource: 'user', updatedAt: 500, messageCount: 5 }),
  );
  store.set(
    'agent-remote:s-rem',
    makeSession({
      id: 's-rem',
      title: 'Remote v1',
      titleSource: 'user',
      hostId: 'host-remote',
      agentId: 'agent-remote',
      agentName: 'Remote',
      updatedAt: 510,
      messageCount: 5,
    }),
  );

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 500, session_ids: ['s-other'] }],
  });
  pushSessionsChanged({
    hostId: 'host-remote',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-rem'] }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(sidebarTitles().join(' | ')).toContain('Local v1');
  expect(sidebarTitles().join(' | ')).toContain('Remote v1');

  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'Local v2', titleSource: 'user', updatedAt: 520, messageCount: 6 }),
  );
  store.set(
    'agent-remote:s-rem',
    makeSession({
      id: 's-rem',
      title: 'Remote v2',
      titleSource: 'user',
      hostId: 'host-remote',
      agentId: 'agent-remote',
      agentName: 'Remote',
      updatedAt: 530,
      messageCount: 6,
    }),
  );

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 501, session_ids: ['s-other'] }],
  });
  pushSessionsChanged({
    hostId: 'host-remote',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 2, session_ids: ['s-rem'] }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(sidebarTitles().join(' | ')).toContain('Local v2');
  expect(sidebarTitles().join(' | ')).toContain('Remote v2');
});

it('recovers cleanly from a gateway restart seq reset (500 -> 1) and resumes targeted updates', async () => {
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 500, session_ids: ['s-other'] }],
  });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);

  // Gateway restarted without reconnect frame: seq resets from 500 -> 1.
  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'After Restart', titleSource: 'user', updatedAt: 600, messageCount: 7 }),
  );
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'] }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(2);
  expect(sidebarTitles().join(' | ')).toContain('After Restart');

  // Subsequent seq 2 resumes targeted updates with zero additional full refreshes.
  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'Targeted Post-Restart', titleSource: 'user', updatedAt: 650, messageCount: 8 }),
  );
  vi.mocked(ipc.getSession).mockClear();
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 2, session_ids: ['s-other'] }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(2);
  expect(ipc.getSession).toHaveBeenCalledTimes(1);
  expect(sidebarTitles().join(' | ')).toContain('Targeted Post-Restart');
});

it('discards stale targeted fetches resolving after refreshAll while preserving changes that arrive mid-refreshAll', async () => {
  const staleSession = deferred<SessionSummary>();
  const staleApprovals = deferred<{ approvals: GatewayPendingApproval[]; coverage: [] }>();
  vi.mocked(ipc.getSession).mockImplementationOnce(() => staleSession.promise);
  vi.mocked(ipc.listPendingApprovals).mockImplementationOnce(() => staleApprovals.promise);

  // Start targeted fetch (seq 10) that hangs.
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 10, session_ids: ['s-other'] }],
  });
  await settle(300);
  expect(ipc.getSession).toHaveBeenCalledTimes(1);

  // Meanwhile refreshAll runs and completes with fresher session & empty approvals.
  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'Fresh From Full', titleSource: 'user', updatedAt: 800, messageCount: 9 }),
  );
  approvalsByAgent.set('agent-alpha', []);
  pushSessionsChanged({ hostId: 'host-local', type: 'host.reconnected' });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(2);
  expect(sidebarTitles().join(' | ')).toContain('Fresh From Full');

  // Now the older hanging targeted fetch resolves late with stale title & stale approval.
  staleSession.resolve(
    makeSession({ id: 's-other', title: 'Stale Targeted', titleSource: 'user', updatedAt: 700, messageCount: 5 }),
  );
  staleApprovals.resolve({
    approvals: [approval('agent-alpha', 'host-local', 's-other', 'req-stale')],
    coverage: [],
  });
  await settle(50);

  expect(sidebarTitles().join(' | ')).toContain('Fresh From Full');
  expect(sidebarTitles().join(' | ')).not.toContain('Stale Targeted');
  expect(document.body.textContent).toContain('1 Approval Pending');

  // Part B: a change arriving WHILE refreshAll is in flight must not be lost.
  const inFlightFull = deferred<{ sessions: SessionSummary[]; errors: [] }>();
  const snapshotBefore = [...store.values()].map((s) => ({ ...s }));
  vi.mocked(ipc.listAllSessions).mockImplementationOnce(() => inFlightFull.promise);
  vi.mocked(ipc.getSession).mockClear();

  pushSessionsChanged({ hostId: 'host-local', type: 'host.reconnected' });
  await settle(300);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(4);

  // Session updates while refreshAll is still awaiting listAllSessions.
  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'Changed Mid-Refresh', titleSource: 'user', updatedAt: 900, messageCount: 10 }),
  );
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'] }],
  });
  // Complete the older in-flight refreshAll snapshot.
  inFlightFull.resolve({ sessions: snapshotBefore, errors: [] });
  await settle(600);

  expect(ipc.getSession).toHaveBeenCalledWith('agent-alpha', 's-other');
  expect(sidebarTitles().join(' | ')).toContain('Changed Mid-Refresh');
});

it('falls back to a full refresh when a targeted getSession fails with a non-404 error', async () => {
  store.set(
    'agent-beta:s-beta',
    makeSession({ id: 's-beta', title: 'Beta Updated', titleSource: 'user', agentId: 'agent-beta', agentName: 'Beta', updatedAt: 600 }),
  );
  store.set(
    'agent-alpha:s-other',
    makeSession({ id: 's-other', title: 'Recovered Via Full', titleSource: 'user', updatedAt: 610 }),
  );
  vi.mocked(ipc.getSession).mockImplementation(async (agentId, sessionId) => {
    if (agentId === 'agent-alpha' && sessionId === 's-other') {
      throw new Error('HTTP 503 Service Unavailable');
    }
    const found = store.get(`${agentId}:${sessionId}`);
    if (!found) throw new Error('404');
    return found;
  });

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [
      { profile: 'default', seq: 1, session_ids: ['s-other'] },
      { profile: 'p1', seq: 1, session_ids: ['s-beta'] },
    ],
  });
  await settle(600);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(2);
  const titles = sidebarTitles().join(' | ');
  expect(titles).toContain('Beta Updated');
  expect(titles).toContain('Recovered Via Full');
});

it('shows and clears non-live cron approvals promptly and ignores out-of-order stale approval responses', async () => {
  store.set(
    'agent-alpha:s-cron',
    makeSession({ id: 's-cron', title: 'Nightly Cron', source: 'cron', updatedAt: 700, messageCount: 2 }),
  );
  approvalsByAgent.set('agent-alpha', [approval('agent-alpha', 'host-local', 's-cron', 'req-cron')]);

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-cron'] }],
  });
  await settle(300);
  expect(document.body.textContent).toContain('2 Approvals Pending');

  // Overlap two targeted approval fetches for agent-alpha: #1 hangs with stale approval, #2 resolves fast with [].
  const slowApproval = deferred<{ approvals: GatewayPendingApproval[]; coverage: [] }>();
  vi.mocked(ipc.listPendingApprovals).mockImplementationOnce(() => slowApproval.promise);
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 2, session_ids: ['s-cron'] }],
  });
  await settle(300);

  // Approval resolves on gateway before slow #1 finishes.
  approvalsByAgent.set('agent-alpha', []);
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 3, session_ids: ['s-cron'] }],
  });
  await settle(300);
  expect(document.body.textContent).toContain('1 Approval Pending');

  // Late stale response #1 must NOT resurrect the resolved approval.
  slowApproval.resolve({
    approvals: [approval('agent-alpha', 'host-local', 's-cron', 'req-cron')],
    coverage: [],
  });
  await settle(50);
  expect(document.body.textContent).toContain('1 Approval Pending');
});

it('isolates per-agent approval fetch failures without wiping siblings and reconciles on the next poll tick', async () => {
  // Seed approvals on alpha, beta, and remote (3 total).
  approvalsByAgent.set('agent-alpha', [approval('agent-alpha', 'host-local', 's-other', 'req-alpha')]);
  approvalsByAgent.set('agent-beta', [approval('agent-beta', 'host-local', 's-beta', 'req-beta')]);
  pushSessionsChanged({ hostId: 'host-local', type: 'host.reconnected' });
  await settle(300);
  expect(document.body.textContent).toContain('3 Approvals Pending');

  // Now beta resolves its approval, while alpha's scoped approval fetch fails transiently.
  approvalsByAgent.set('agent-beta', []);
  vi.mocked(ipc.listPendingApprovals).mockImplementation(async (agentIds) => {
    if (agentIds?.includes('agent-alpha')) throw new Error('gateway timeout');
    const approvals = !agentIds
      ? [...approvalsByAgent.values()].flat()
      : agentIds.flatMap((id) => approvalsByAgent.get(id) ?? []);
    return { approvals, coverage: [] };
  });

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [
      { profile: 'default', seq: 1, session_ids: ['s-other'] },
      { profile: 'p1', seq: 1, session_ids: ['s-beta'] },
    ],
  });
  await settle(300);

  // Beta cleared immediately; alpha (failed) and remote (untouched sibling) both stay intact.
  expect(document.body.textContent).toContain('2 Approvals Pending');

  // Next remoteRunning poll reconciles once alpha recovers and clears its resolved approval.
  approvalsByAgent.set('agent-alpha', []);
  vi.mocked(ipc.listPendingApprovals).mockImplementation(async (agentIds) => {
    const approvals = !agentIds
      ? [...approvalsByAgent.values()].flat()
      : agentIds.flatMap((id) => approvalsByAgent.get(id) ?? []);
    return { approvals, coverage: [] };
  });
  await settle(16_000);
  expect(document.body.textContent).toContain('1 Approval Pending');
});

it('prevents an in-flight getSession from resurrecting a session deleted by deleted_ids', async () => {
  const slowFetch = deferred<SessionSummary>();
  vi.mocked(ipc.getSession).mockImplementationOnce(() => slowFetch.promise);

  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'] }],
  });
  await settle(300);

  // Before slowFetch resolves, the session is deleted.
  store.delete('agent-alpha:s-other');
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 2, deleted_ids: ['s-other'] }],
  });
  await settle(300);
  expect(sidebarTitles().join(' | ')).not.toContain('Other Chat');

  // Slow fetch from seq 1 resolves late and must not resurrect the deleted session.
  slowFetch.resolve(makeSession({ id: 's-other', title: 'Zombie Chat', updatedAt: 999 }));
  await settle(50);
  expect(sidebarTitles().join(' | ')).not.toContain('Zombie Chat');
  expect(sidebarTitles().join(' | ')).not.toContain('Other Chat');
});

it('cleans up pending debounce timers, seqs, sessions, and approvals when config-changed removes a host', async () => {
  // Queue a targeted update for host-remote, but remove host-remote before the 250ms debounce fires.
  pushSessionsChanged({
    hostId: 'host-remote',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-rem'] }],
  });
  await settle(100);

  store.delete('agent-remote:s-rem');
  approvalsByAgent.delete('agent-remote');
  const reducedConfig: IrisConfig = {
    ...bootstrap.config,
    hosts: bootstrap.config.hosts.filter((h) => h.id !== 'host-remote'),
    agents: bootstrap.config.agents.filter((a) => a.hostId !== 'host-remote'),
  };
  pushConfigChanged(reducedConfig);
  await settle(400);

  expect(ipc.getSession).not.toHaveBeenCalledWith('agent-remote', 's-rem');
  expect(sidebarTitles().join(' | ')).not.toContain('Remote Chat');
  expect(document.body.textContent).not.toContain('Approval Pending');

  // Subsequent stray events for the removed host must be complete no-ops.
  vi.mocked(ipc.listAllSessions).mockClear();
  vi.mocked(ipc.getSession).mockClear();
  pushSessionsChanged({
    hostId: 'host-remote',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 2, session_ids: ['s-rem'] }],
  });
  pushSessionsChanged({ hostId: 'host-remote', type: 'host.reconnected' });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(ipc.getSession).toHaveBeenCalledTimes(0);
});

it('moves a session to its new project when cwd actually changes on a targeted refresh', async () => {
  store.set(
    'agent-alpha:s-other',
    makeSession({
      id: 's-other',
      title: 'Moved Chat',
      titleSource: 'user',
      cwd: '/workspace/other-project',
      gitRepoRoot: '/workspace/other-project',
      projectName: 'other-project',
      updatedAt: 550,
      messageCount: 5,
    }),
  );
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [{ profile: 'default', seq: 1, session_ids: ['s-other'] }],
  });
  await settle(300);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(0);
  expect(document.body.textContent).toContain('other-project');
  expect(sidebarTitles().join(' | ')).toContain('Moved Chat');
});
