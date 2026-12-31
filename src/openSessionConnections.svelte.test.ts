// @vitest-environment jsdom
/**
 * Startup and config-change session link dialing must open distinct hosts concurrently so
 * one slow or offline host never holds healthy hosts behind it, while still deduplicating
 * multiple agents on the same host and guarding stale dials across config changes or unmount.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import * as sandboxesIpc from './lib/sandboxesIpc';
import * as workspaceIpc from './lib/settings/workspaceIpc';
import type { AppBootstrap, IrisConfig, SessionLinkStatus } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/sandboxesIpc', { spy: true });
vi.mock('./lib/settings/workspaceIpc', { spy: true });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConfig(hostSpecs: Array<{ id: string; agents: string[] }>): IrisConfig {
  const hosts = hostSpecs.map((h, i) => ({
    id: h.id,
    name: `Host ${i + 1}`,
    baseUrl: `http://127.0.0.1:${18000 + i}`,
    secretRef: `iris-test-${h.id}`,
    sessionConnection: 'auto' as const,
  }));
  const agents = hostSpecs.flatMap((h, i) =>
    h.agents.map((aid, j) => ({
      id: aid,
      hostId: h.id,
      profile: j === 0 ? null : `profile-${j}`,
      name: `${h.id}-${aid}`,
      color: '#6366f1',
      defaultProject: null,
    })),
  );
  return {
    version: 1,
    hosts,
    agents,
    projects: [],
    ui: {
      groupBy: 'updated',
      orderBy: 'updated',
      orderDirection: 'desc',
      density: 'comfortable',
      projectOrder: [],
    },
  };
}

function makeBootstrap(config: IrisConfig): AppBootstrap {
  return {
    appVersion: '0.5.0',
    buildSha: 'test',
    buildDate: '2026-01-01',
    configPath: '/tmp/iris-test/config.json',
    config,
  };
}

function sessionLinksFor(config: IrisConfig, connectedHosts: ReadonlySet<string> = new Set()): SessionLinkStatus[] {
  return config.agents.map((a) => ({
    agentId: a.id,
    hostId: a.hostId,
    mode: 'session',
    state: connectedHosts.has(a.hostId) ? 'connected' : 'idle',
    detail: null,
  }));
}

let app: ReturnType<typeof mount> | null = null;
let emitConfigChanged: ((cfg: IrisConfig) => void) | null = null;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  emitConfigChanged = null;
  vi.mocked(workspaceIpc.listenConfigChanged).mockImplementation(async (fn) => {
    emitConfigChanged = fn;
    return () => {
      emitConfigChanged = null;
    };
  });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [], errors: [] });
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([]);
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({ approvals: [], coverage: [] });
  vi.mocked(ipc.listRunningSessions).mockResolvedValue([]);
  vi.mocked(sandboxesIpc.listSandboxes).mockResolvedValue([]);
  vi.mocked(ipc.getSessionSeen).mockResolvedValue({});
  vi.mocked(ipc.loadLocalSessionState).mockResolvedValue(null);
  vi.mocked(ipc.getRestartResumeState).mockResolvedValue(null);
  vi.mocked(ipc.takePendingDeepLink).mockResolvedValue(null);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
});

afterEach(async () => {
  if (app) {
    await unmount(app);
    app = null;
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('dials all distinct hosts concurrently before host #1 resolves and refreshes links immediately for healthy hosts', async () => {
  const config = makeConfig([
    { id: 'host-1', agents: ['agent-1'] },
    { id: 'host-2', agents: ['agent-2'] },
    { id: 'host-3', agents: ['agent-3'] },
    { id: 'host-4', agents: ['agent-4'] },
    { id: 'host-5', agents: ['agent-5'] },
    { id: 'host-6', agents: ['agent-6'] },
  ]);
  const connected = new Set<string>();
  const pending = new Map<string, Deferred<boolean>>();
  let inFlight = 0;
  let maxInFlight = 0;

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(makeBootstrap(config));
  vi.mocked(ipc.getSessionLinks).mockImplementation(async () => sessionLinksFor(config, connected));
  vi.mocked(ipc.watchSession).mockImplementation((agentId) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const d = deferred<boolean>();
    pending.set(agentId, d);
    return d.promise.finally(() => {
      inFlight -= 1;
    });
  });

  app = mount(App, { target: document.body });
  await settle();

  // Count-based regression guard: all 6 distinct hosts must be dialed concurrently before host-1 settles.
  expect(ipc.watchSession).toHaveBeenCalledTimes(6);
  expect(maxInFlight).toBe(6);
  for (let i = 1; i <= 6; i++) {
    expect(ipc.watchSession).toHaveBeenCalledWith(`agent-${i}`, null);
  }

  const linksBeforeHealthyResolve = vi.mocked(ipc.getSessionLinks).mock.calls.length;

  // Resolve healthy hosts #2-#6 while host #1 remains hung.
  for (let i = 2; i <= 6; i++) {
    connected.add(`host-${i}`);
    pending.get(`agent-${i}`)!.resolve(true);
  }
  await settle();

  // Healthy hosts must trigger a coalesced session-links refresh immediately without waiting for host #1.
  const linksAfterHealthyResolve = vi.mocked(ipc.getSessionLinks).mock.calls.length;
  expect(linksAfterHealthyResolve).toBeGreaterThan(linksBeforeHealthyResolve);
  expect(linksAfterHealthyResolve - linksBeforeHealthyResolve).toBeLessThanOrEqual(2);
  expect(inFlight).toBe(1);

  // Finally settle host #1.
  connected.add('host-1');
  pending.get('agent-1')!.resolve(true);
  await settle();
  expect(inFlight).toBe(0);
});

it('deduplicates multiple agents sharing a host to exactly one watchSession dial per host', async () => {
  const config = makeConfig([
    { id: 'host-1', agents: ['agent-1a', 'agent-1b', 'agent-1c'] },
    { id: 'host-2', agents: ['agent-2a', 'agent-2b'] },
    { id: 'host-3', agents: ['agent-3a', 'agent-3b'] },
  ]);
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(makeBootstrap(config));
  vi.mocked(ipc.getSessionLinks).mockResolvedValue(sessionLinksFor(config));
  vi.mocked(ipc.watchSession).mockResolvedValue(true);

  app = mount(App, { target: document.body });
  await settle();

  expect(ipc.watchSession).toHaveBeenCalledTimes(3);
  expect(ipc.watchSession).toHaveBeenCalledWith('agent-1a', null);
  expect(ipc.watchSession).toHaveBeenCalledWith('agent-2a', null);
  expect(ipc.watchSession).toHaveBeenCalledWith('agent-3a', null);
});

it('isolates host rejection/failure so sibling hosts succeed and the failed host retries cleanly', async () => {
  const config = makeConfig([
    { id: 'host-1', agents: ['agent-1'] },
    { id: 'host-2', agents: ['agent-2'] },
    { id: 'host-3', agents: ['agent-3'] },
    { id: 'host-4', agents: ['agent-4'] },
  ]);
  const d1 = deferred<boolean>();
  const d2 = deferred<boolean>();
  const d3 = deferred<boolean>();
  const d4 = deferred<boolean>();
  const dialMap = new Map<string, Deferred<boolean>>([
    ['agent-1', d1],
    ['agent-2', d2],
    ['agent-3', d3],
    ['agent-4', d4],
  ]);
  const watchCalls: string[] = [];

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(makeBootstrap(config));
  vi.mocked(ipc.getSessionLinks).mockResolvedValue(sessionLinksFor(config));
  vi.mocked(ipc.watchSession).mockImplementation((agentId) => {
    watchCalls.push(agentId);
    const pending = dialMap.get(agentId);
    if (pending) {
      dialMap.delete(agentId);
      return pending.promise;
    }
    return Promise.resolve(true);
  });

  app = mount(App, { target: document.body });
  await settle();
  expect(watchCalls).toEqual(['agent-1', 'agent-2', 'agent-3', 'agent-4']);

  const refreshesBeforeFail = vi.mocked(ipc.listAllSessions).mock.calls.length;

  // Host #2 rejects with a network error (and Host #1 resolves false) while Hosts #3 and #4 succeed.
  d1.resolve(true);
  d2.reject(new Error('host-2 connection refused'));
  d3.resolve(true);
  d4.resolve(true);
  await settle(60);

  // Failure in openSessionConnections schedules a gateway refresh without breaking sibling hosts.
  expect(vi.mocked(ipc.listAllSessions).mock.calls.length).toBeGreaterThan(refreshesBeforeFail);

  // A subsequent config-changed re-dials only failed host #2, never healthy hosts #1, #3, #4.
  watchCalls.length = 0;
  emitConfigChanged!(config);
  await settle();
  expect(watchCalls).toEqual(['agent-2']);
});

it('deduplicates mid-flight re-entry and drops stale dials when a host is removed or app unmounts', async () => {
  const config2 = makeConfig([
    { id: 'host-1', agents: ['agent-1a', 'agent-1b'] },
    { id: 'host-2', agents: ['agent-2'] },
  ]);
  const configUpdated = makeConfig([
    { id: 'host-2', agents: ['agent-2'] },
    { id: 'host-3', agents: ['agent-3'] },
  ]);
  let activeConfig = config2;
  const pending = new Map<string, Deferred<boolean>>();
  const watchCalls: string[] = [];

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(makeBootstrap(config2));
  vi.mocked(ipc.getSessionLinks).mockImplementation(async () => sessionLinksFor(activeConfig));
  vi.mocked(ipc.watchSession).mockImplementation((agentId) => {
    watchCalls.push(agentId);
    const d = deferred<boolean>();
    pending.set(agentId, d);
    return d.promise;
  });

  app = mount(App, { target: document.body });
  await settle();
  expect(watchCalls).toEqual(['agent-1a', 'agent-2']);

  // Mid-flight re-entry with the same config must not re-dial host-1 (not even via sibling agent-1b) or host-2.
  emitConfigChanged!(config2);
  await settle();
  expect(watchCalls).toEqual(['agent-1a', 'agent-2']);

  // Config change removes host-1 and adds host-3 while host-1 and host-2 are still mid-dial.
  activeConfig = configUpdated;
  emitConfigChanged!(configUpdated);
  await settle();
  expect(watchCalls).toEqual(['agent-1a', 'agent-2', 'agent-3']);

  // Host-1's stale dial fails after removal: must NOT trigger refreshSessionLinks or gateway refresh.
  const linksBeforeStale = vi.mocked(ipc.getSessionLinks).mock.calls.length;
  const sessionsBeforeStale = vi.mocked(ipc.listAllSessions).mock.calls.length;
  pending.get('agent-1a')!.resolve(false);
  await settle(100);
  expect(vi.mocked(ipc.getSessionLinks).mock.calls.length).toBe(linksBeforeStale);
  expect(vi.mocked(ipc.listAllSessions).mock.calls.length).toBe(sessionsBeforeStale);

  // Unmount while host-2 and host-3 are still mid-dial: late settlements must be no-ops.
  await unmount(app);
  app = null;
  const linksBeforeUnmountResolve = vi.mocked(ipc.getSessionLinks).mock.calls.length;
  const sessionsBeforeUnmountResolve = vi.mocked(ipc.listAllSessions).mock.calls.length;
  pending.get('agent-2')!.resolve(true);
  pending.get('agent-3')!.reject(new Error('unmounted'));
  await settle(100);
  expect(vi.mocked(ipc.getSessionLinks).mock.calls.length).toBe(linksBeforeUnmountResolve);
  expect(vi.mocked(ipc.listAllSessions).mock.calls.length).toBe(sessionsBeforeUnmountResolve);
});

it('bounds concurrent dials in openSessionConnections to 6 when >6 hosts exist while keeping fast hosts unblocked by a slow host', async () => {
  // Host #0 is an API-mode host holding the initial draft so agentInView stays null and
  // openSessionConnections() itself owns dialing all 10 session-connection hosts.
  const config = makeConfig([
    { id: 'host-api', agents: ['agent-api'] },
    ...Array.from({ length: 10 }, (_, idx) => ({ id: `host-${idx + 1}`, agents: [`agent-${idx + 1}`] })),
  ]);
  const links: SessionLinkStatus[] = config.agents.map((a) => ({
    agentId: a.id,
    hostId: a.hostId,
    mode: a.hostId === 'host-api' ? 'api' : 'session',
    state: 'idle',
    detail: null,
  }));
  const pending = new Map<string, Deferred<boolean>>();
  let inFlight = 0;
  let maxInFlight = 0;

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(makeBootstrap(config));
  vi.mocked(ipc.getSessionLinks).mockResolvedValue(links);
  vi.mocked(ipc.watchSession).mockImplementation((agentId) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const d = deferred<boolean>();
    pending.set(agentId, d);
    return d.promise.finally(() => {
      inFlight -= 1;
    });
  });

  app = mount(App, { target: document.body });
  await settle();

  // First wave launches 6 concurrent dials (never 10 at once).
  expect(ipc.watchSession).toHaveBeenCalledTimes(6);
  expect(maxInFlight).toBe(6);

  // Resolve hosts #2-#6 while host #1 stays hung: remaining hosts #7-#10 immediately take freed slots.
  for (let i = 2; i <= 6; i++) {
    pending.get(`agent-${i}`)!.resolve(true);
  }
  await settle();
  expect(ipc.watchSession).toHaveBeenCalledTimes(10);
  expect(maxInFlight).toBe(6);

  for (let i = 7; i <= 10; i++) {
    pending.get(`agent-${i}`)!.resolve(true);
  }
  await settle();
  expect(inFlight).toBe(1);

  pending.get('agent-1')!.resolve(true);
  await settle();
  expect(inFlight).toBe(0);
});

it('ignores a stale dial failure after a host was removed and re-added mid-flight', async () => {
  const configWith2 = makeConfig([
    { id: 'host-api', agents: ['agent-api'] },
    { id: 'host-1', agents: ['agent-1'] },
    { id: 'host-2', agents: ['agent-2'] },
  ]);
  const configWithout1 = makeConfig([
    { id: 'host-api', agents: ['agent-api'] },
    { id: 'host-2', agents: ['agent-2'] },
  ]);
  let activeConfig = configWith2;
  const attemptsByAgent = new Map<string, Array<Deferred<boolean>>>();

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(makeBootstrap(configWith2));
  vi.mocked(ipc.getSessionLinks).mockImplementation(async () =>
    activeConfig.agents.map((a) => ({
      agentId: a.id,
      hostId: a.hostId,
      mode: a.hostId === 'host-api' ? 'api' : 'session',
      state: 'idle',
      detail: null,
    })),
  );
  vi.mocked(ipc.watchSession).mockImplementation((agentId) => {
    const d = deferred<boolean>();
    const list = attemptsByAgent.get(agentId) ?? [];
    list.push(d);
    attemptsByAgent.set(agentId, list);
    return d.promise;
  });

  app = mount(App, { target: document.body });
  await settle();
  expect(attemptsByAgent.get('agent-1')).toHaveLength(1);
  expect(attemptsByAgent.get('agent-2')).toHaveLength(1);
  attemptsByAgent.get('agent-2')![0].resolve(true);
  await settle();

  // Remove host-1, then immediately re-add host-1 while attempt #1 is still hanging.
  activeConfig = configWithout1;
  emitConfigChanged!(configWithout1);
  await settle();
  activeConfig = configWith2;
  emitConfigChanged!(configWith2);
  await settle();
  expect(attemptsByAgent.get('agent-1')).toHaveLength(2);

  // Attempt #2 succeeds; then stale attempt #1 fails later. Must not clear host-1 from warmedAgents.
  attemptsByAgent.get('agent-1')![1].resolve(true);
  await settle();
  attemptsByAgent.get('agent-1')![0].reject(new Error('stale timeout'));
  await settle(60);

  // Another config-changed must NOT re-dial host-1 because attempt #2 is still valid.
  emitConfigChanged!(configWith2);
  await settle();
  expect(attemptsByAgent.get('agent-1')).toHaveLength(2);
});
