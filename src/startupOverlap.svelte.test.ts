// @vitest-environment jsdom
/**
 * Startup overlap invariants: event listeners attach concurrently before reads, independent
 * startup reads overlap in flight, `get_session_links` is not called redundantly, out-of-order
 * answers apply in deterministic order, and non-critical read failures never block the list.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import * as folderIpc from './lib/projectFolderIpc';
import * as sandboxesIpc from './lib/sandboxesIpc';
import * as workspaceIpc from './lib/settings/workspaceIpc';
import * as transport from './lib/transport';
import type { AppBootstrap, HostHealthStatus, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/sandboxesIpc', { spy: true });
vi.mock('./lib/projectFolderIpc', { spy: true });
vi.mock('./lib/settings/workspaceIpc', { spy: true });
vi.mock('./lib/transport', { spy: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleSession: SessionSummary = {
  id: 'sess-unread',
  title: 'Unread Startup Session',
  hostId: 'local',
  agentId: 'local-root',
  agentName: 'Primary',
  agentColor: '#6366f1',
  projectName: 'Demo',
  cwd: '/workspace/demo-app',
  gitBranch: 'main',
  model: 'demo-model',
  provider: 'test',
  preview: 'Latest assistant message',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 100,
  updatedAt: 200,
  messageCount: 4,
  source: 'api_server',
};

const sampleHealth: HostHealthStatus[] = [
  {
    hostId: 'local',
    name: 'Local Gateway',
    baseUrl: 'http://127.0.0.1:8642',
    online: true,
    status: 'online',
    version: '1.0.0',
    gatewayState: null,
    activeRuns: 0,
    latencyMs: 1,
    hasSecret: true,
    error: null,
  },
];

let app: ReturnType<typeof mount> | null = null;
let baseBootstrap: AppBootstrap;

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  }
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  localStorage.clear();
  const actual = await vi.importActual<typeof ipc>('./lib/ipc');
  baseBootstrap = await actual.getAppBootstrap();
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(baseBootstrap);
  vi.mocked(ipc.getHostsHealth).mockResolvedValue(sampleHealth);
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [sampleSession], errors: [] });
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({ approvals: [], coverage: [] });
  vi.mocked(ipc.getSessionSeen).mockResolvedValue({});
  vi.mocked(ipc.loadLocalSessionState).mockResolvedValue({});
  vi.mocked(ipc.getSessionLinks).mockResolvedValue([]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [], errors: [] });
  vi.mocked(ipc.listRunningSessions).mockResolvedValue([]);
  vi.mocked(ipc.takePendingDeepLink).mockResolvedValue(null);
  vi.mocked(ipc.getRestartResumeState).mockResolvedValue(null);
  vi.mocked(ipc.checkAppUpdates).mockResolvedValue({
    channel: 'stable',
    updateAvailable: false,
    currentVersion: '0.5.0',
    currentSha: '0000000',
    latestVersion: '0.5.0',
    latestSha: '0000000',
    latestDate: null,
    commitsBehind: 0,
    canApplyInApp: false,
    mode: 'up_to_date',
    releaseUrl: null,
    assetName: null,
    assetUrl: null,
    repoAvailable: false,
    gatewayRestartNeeded: false,
    pluginChanged: false,
    summary: 'Up to date',
    checkedAtSecs: 0,
  });
  vi.mocked(ipc.saveSessionSeen).mockResolvedValue(undefined);
  vi.mocked(ipc.saveLocalSessionState).mockResolvedValue(undefined);
  vi.mocked(ipc.watchSession).mockResolvedValue(true);
  vi.mocked(sandboxesIpc.listSandboxes).mockResolvedValue([]);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('startup overlap and deduplication', () => {
  it('registers listeners concurrently before firing startup reads, overlaps reads, and calls get_session_links once', async () => {
    let listenersInFlight = 0;
    let peakListenersInFlight = 0;
    const listenerGates: Array<() => void> = [];
    const gateListener = () => {
      listenersInFlight += 1;
      peakListenersInFlight = Math.max(peakListenersInFlight, listenersInFlight);
      return new Promise<() => void>((resolve) => {
        listenerGates.push(() => {
          listenersInFlight -= 1;
          resolve(() => {});
        });
      });
    };

    vi.mocked(ipc.listenRunEvents).mockImplementation(gateListener);
    vi.mocked(ipc.listenSessionTurns).mockImplementation(gateListener);
    vi.mocked(ipc.listenSubagentEvents).mockImplementation(gateListener);
    vi.mocked(ipc.listenSessionsChanged).mockImplementation(gateListener);
    vi.mocked(ipc.listenCronChanged).mockImplementation(gateListener);
    vi.mocked(ipc.listenHostLinkReady).mockImplementation(gateListener);
    vi.mocked(ipc.listenRestartResumeUpdated).mockImplementation(gateListener);
    vi.mocked(ipc.listenDeepLink).mockImplementation(gateListener);
    vi.mocked(sandboxesIpc.listenSandboxesChanged).mockImplementation(gateListener);
    vi.mocked(workspaceIpc.listenConfigChanged).mockImplementation(gateListener);
    vi.mocked(folderIpc.listenFolderDrops).mockImplementation(gateListener);

    const reads = {
      bootstrap: deferred<AppBootstrap>(),
      sessions: deferred<{ sessions: SessionSummary[]; errors: [] }>(),
      health: deferred<HostHealthStatus[]>(),
      seen: deferred<unknown>(),
      localState: deferred<unknown>(),
      approvals: deferred<{ approvals: []; coverage: [] }>(),
      links: deferred<[]>(),
      sandboxes: deferred<[]>(),
    };
    let readsInFlight = 0;
    let peakReadsInFlight = 0;
    const track = <T,>(d: ReturnType<typeof deferred<T>>) => {
      readsInFlight += 1;
      peakReadsInFlight = Math.max(peakReadsInFlight, readsInFlight);
      return d.promise.finally(() => {
        readsInFlight -= 1;
      });
    };

    vi.mocked(ipc.getAppBootstrap).mockImplementation(() => track(reads.bootstrap));
    vi.mocked(ipc.listAllSessions).mockImplementation(() => track(reads.sessions));
    vi.mocked(ipc.getHostsHealth).mockImplementation(() => track(reads.health));
    vi.mocked(ipc.getSessionSeen).mockImplementation(() => track(reads.seen));
    vi.mocked(ipc.loadLocalSessionState).mockImplementation(() => track(reads.localState));
    vi.mocked(ipc.listPendingApprovals).mockImplementation(() => track(reads.approvals));
    vi.mocked(ipc.getSessionLinks).mockImplementation(() => track(reads.links));
    vi.mocked(sandboxesIpc.listSandboxes).mockImplementation(() => track(reads.sandboxes));

    app = mount(App, { target: document.body });
    await settle(3);

    // All 11 listeners must be registered concurrently before any startup data read leaves.
    expect(peakListenersInFlight).toBe(11);
    expect(ipc.getAppBootstrap).not.toHaveBeenCalled();
    expect(ipc.listAllSessions).not.toHaveBeenCalled();

    for (const release of listenerGates) release();
    await settle(3);

    // All 5 host-independent startup reads must be in flight concurrently
    // (per-host listAllSessions, health and approvals follow once bootstrap names the hosts).
    expect(peakReadsInFlight).toBe(5);
    expect(readsInFlight).toBe(5);

    reads.bootstrap.resolve(baseBootstrap);
    reads.sessions.resolve({ sessions: [sampleSession], errors: [] });
    reads.health.resolve(sampleHealth);
    reads.seen.resolve({});
    reads.localState.resolve({});
    reads.approvals.resolve({ approvals: [], coverage: [] });
    reads.links.resolve([]);
    reads.sandboxes.resolve([]);
    await settle();

    expect(document.body.textContent).toContain('Unread Startup Session');
    // Deduplication invariant: startup asks get_session_links once, not three times.
    expect(ipc.getSessionLinks).toHaveBeenCalledTimes(1);
  });

  it('applies state identically when parallel startup reads resolve out of order', async () => {
    const dBootstrap = deferred<AppBootstrap>();
    const dSessions = deferred<{ sessions: SessionSummary[]; errors: [] }>();
    const dHealth = deferred<HostHealthStatus[]>();
    const dSeen = deferred<unknown>();
    const dLocal = deferred<unknown>();
    const dLinks = deferred<[]>();

    vi.mocked(ipc.getAppBootstrap).mockReturnValue(dBootstrap.promise);
    vi.mocked(ipc.listAllSessions).mockReturnValue(dSessions.promise);
    vi.mocked(ipc.getHostsHealth).mockReturnValue(dHealth.promise);
    vi.mocked(ipc.getSessionSeen).mockReturnValue(dSeen.promise);
    vi.mocked(ipc.loadLocalSessionState).mockReturnValue(dLocal.promise);
    vi.mocked(ipc.getSessionLinks).mockReturnValue(dLinks.promise);

    app = mount(App, { target: document.body });
    await settle(3);

    // Resolve in reverse dependency order: list & health first, bootstrap dead last.
    dSessions.resolve({ sessions: [sampleSession], errors: [] });
    dHealth.resolve(sampleHealth);
    dLinks.resolve([]);
    // Mark sess-unread as last seen at messageCount 2 so messageCount 4 shows as unread.
    dSeen.resolve({ 'local-root:sess-unread': { updatedAt: 150, messageCount: 2 } });
    dLocal.resolve({
      pendingSessions: [
        {
          id: 'draft-1',
          agentId: 'local-root',
          draft: 'Saved draft text',
          pinned: true,
          createdAt: 120,
          updatedAt: 120,
        },
      ],
    });
    await settle(3);

    // Nothing from the list should render before bootstrap is applied.
    expect(document.body.textContent).not.toContain('Unread Startup Session');

    dBootstrap.resolve({
      ...baseBootstrap,
      config: {
        ...baseBootstrap.config,
        ui: { ...baseBootstrap.config.ui, theme: 'morning' },
      },
    });
    await settle();

    // Theme from bootstrap, restored draft from local state, and unread dot from seen markers
    // must all be applied in deterministic order.
    expect(document.documentElement.getAttribute('data-theme')).toBe('morning');
    expect(document.body.textContent).toContain('Unread Startup Session');
    expect(document.querySelector('[aria-label="Unread"]')).not.toBeNull();
    expect(ipc.getSessionLinks).toHaveBeenCalledTimes(1);
  });

  it('still loads the session list when non-critical startup reads fail', async () => {
    vi.mocked(sandboxesIpc.listSandboxes).mockRejectedValue(new Error('sandboxes unavailable'));
    vi.mocked(ipc.loadLocalSessionState).mockRejectedValue(new Error('local state unreadable'));
    vi.mocked(ipc.getSessionSeen).mockRejectedValue(new Error('seen markers unreadable'));
    vi.mocked(ipc.getSessionLinks).mockRejectedValue(new Error('links unavailable'));
    vi.mocked(ipc.listPendingApprovals).mockRejectedValue(new Error('approvals unavailable'));

    app = mount(App, { target: document.body });
    await settle();

    expect(document.body.textContent).toContain('Unread Startup Session');
    expect(document.body.textContent).not.toContain('Bootstrap error');
    expect(ipc.getSessionLinks).toHaveBeenCalledTimes(1);
  });

  it('surfaces a bootstrap failure cleanly without unhandled rejections from sibling reads', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const nodeProcess = (
      globalThis as {
        process?: {
          on(event: string, fn: (reason: unknown) => void): void;
          off(event: string, fn: (reason: unknown) => void): void;
        };
      }
    ).process;
    nodeProcess?.on('unhandledRejection', onUnhandled);
    try {
      vi.mocked(ipc.getAppBootstrap).mockRejectedValue(new Error('gateway offline'));
      vi.mocked(ipc.listAllSessions).mockRejectedValue(new Error('sessions offline'));
      vi.mocked(ipc.getHostsHealth).mockRejectedValue(new Error('health offline'));
      vi.mocked(sandboxesIpc.listSandboxes).mockRejectedValue(new Error('sandboxes offline'));

      app = mount(App, { target: document.body });
      await settle();

      expect(document.body.textContent).toContain('Bootstrap error: gateway offline');
      expect(unhandled).toEqual([]);
    } finally {
      nodeProcess?.off('unhandledRejection', onUnhandled);
    }
  });

  it('still refreshes session links once after warming a native session-connection host', async () => {
    vi.mocked(ipc.getSessionLinks).mockResolvedValue([
      { agentId: 'local-root', hostId: 'local', mode: 'session', state: 'connected', detail: null },
    ]);
    vi.mocked(ipc.watchSession).mockResolvedValue(true);

    app = mount(App, { target: document.body });
    await settle();

    expect(ipc.watchSession).toHaveBeenCalledWith('local-root', null);
    // Once for initial startup read, once after warming the native connection (never a third duplicate from refreshAll).
    expect(ipc.getSessionLinks).toHaveBeenCalledTimes(2);
  });

  it('recovers automatically when the event stream reconnects after a mid-startup connection drop', async () => {
    let fireMissed!: () => void;
    vi.mocked(transport.onEventsMissed).mockImplementation((fn) => {
      fireMissed = fn;
      return () => {};
    });
    vi.mocked(ipc.getAppBootstrap)
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValue(baseBootstrap);
    vi.mocked(ipc.listAllSessions)
      .mockResolvedValue({ sessions: [sampleSession], errors: [] });

    app = mount(App, { target: document.body });
    await settle();
    expect(document.body.textContent).toContain('Bootstrap error: Failed to fetch');

    fireMissed();
    await settle();
    expect(document.body.textContent).not.toContain('Bootstrap error');
    expect(document.body.textContent).toContain('Unread Startup Session');
  });

  it('still recovers if the event stream reconnects while the failing initial bootstrap is still in flight', async () => {
    let fireMissed!: () => void;
    vi.mocked(transport.onEventsMissed).mockImplementation((fn) => {
      fireMissed = fn;
      return () => {};
    });
    const firstBootstrap = deferred<AppBootstrap>();
    vi.mocked(ipc.getAppBootstrap)
      .mockReturnValueOnce(firstBootstrap.promise)
      .mockResolvedValue(baseBootstrap);

    app = mount(App, { target: document.body });
    await settle(3);

    // Reconnect arrives before the stalled initial request rejects.
    fireMissed();
    await settle(2);
    firstBootstrap.reject(new Error('Connection reset'));
    await settle();

    expect(document.body.textContent).not.toContain('Bootstrap error');
    expect(document.body.textContent).toContain('Unread Startup Session');
  });
});
