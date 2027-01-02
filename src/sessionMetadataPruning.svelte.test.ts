// @vitest-environment jsdom
/**
 * End-to-end pruning of stale seen markers, title records, and existing-session drafts in
 * `App.svelte` based on per-agent `hasMoreByAgent` rather than the 100-row `SESSION_PAGE_LIMIT`
 * heuristic alone.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { EXISTING_DRAFT_STORAGE_PREFIX } from './lib/drafts';
import * as ipc from './lib/ipc';
import * as folderIpc from './lib/projectFolderIpc';
import * as sandboxesIpc from './lib/sandboxesIpc';
import * as workspaceIpc from './lib/settings/workspaceIpc';
import * as transport from './lib/transport';
import type {
  AppBootstrap,
  HostHealthStatus,
  LocalSessionState,
  SeenMarkers,
  SessionSummary,
} from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/projectFolderIpc', { spy: true });
vi.mock('./lib/sandboxesIpc', { spy: true });
vi.mock('./lib/settings/workspaceIpc', { spy: true });
vi.mock('./lib/transport', { spy: true });

const HEALTH: HostHealthStatus = {
  hostId: 'local',
  name: 'Local Gateway',
  baseUrl: 'http://127.0.0.1:8642',
  online: true,
  status: 'ok',
  version: '1.0.0',
  gatewayState: null,
  activeRuns: 0,
  latencyMs: 2,
  hasSecret: true,
  error: null,
};

function makeSessions(count: number): SessionSummary[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `sess-${i}`,
    title: `Chat ${i}`,
    hostId: 'local',
    agentId: 'local-root',
    agentName: 'Primary',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'test',
    preview: `Reply ${i}`,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 100 + i,
    updatedAt: 200 + i,
    messageCount: 2,
    source: 'local',
  }));
}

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
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  localStorage.clear();
  sessionStorage.clear();

  const actual = await vi.importActual<typeof ipc>('./lib/ipc');
  baseBootstrap = await actual.getAppBootstrap();
  vi.mocked(transport.isTauriRuntime).mockReturnValue(true);
  vi.mocked(transport.isWebBackendRuntime).mockReturnValue(false);
  vi.mocked(transport.isPreviewRuntime).mockReturnValue(false);
  vi.mocked(transport.listenEvent).mockResolvedValue(() => {});

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(baseBootstrap);
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([HEALTH]);
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({ approvals: [], coverage: [] });
  vi.mocked(ipc.getSessionLinks).mockResolvedValue([]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [], errors: [] });
  vi.mocked(ipc.listRunningSessions).mockResolvedValue([]);
  vi.mocked(ipc.takePendingDeepLink).mockResolvedValue(null);
  vi.mocked(ipc.getRestartResumeState).mockResolvedValue(null);
  vi.mocked(ipc.checkAppUpdates).mockResolvedValue({
    channel: 'stable',
    updateAvailable: false,
    currentVersion: '0.9.0',
    currentSha: '0000000',
    latestVersion: '0.9.0',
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
  vi.mocked(ipc.patchLocalSessionState).mockResolvedValue(1);
  vi.mocked(ipc.watchSession).mockResolvedValue(true);
  vi.mocked(ipc.listenHostLinkReady).mockResolvedValue(() => {});
  vi.mocked(ipc.listenDeepLink).mockResolvedValue(() => {});
  vi.mocked(folderIpc.listenFolderDrops).mockResolvedValue(() => {});
  vi.mocked(workspaceIpc.listenConfigChanged).mockResolvedValue(() => {});
  vi.mocked(sandboxesIpc.listSandboxes).mockResolvedValue([]);
  vi.mocked(sandboxesIpc.listenSandboxesChanged).mockResolvedValue(() => {});
});

afterEach(async () => {
  if (app) await unmount(app);
  app = null;
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function seedStaleMetadata() {
  const staleKey = 'local-root:sess-deleted';
  const liveKey = 'local-root:sess-0';
  const seen: SeenMarkers = {
    [staleKey]: { updatedAt: 150, messageCount: 3 },
    [liveKey]: { updatedAt: 200, messageCount: 2 },
  };
  const localState: LocalSessionState = {
    version: 1,
    pendingSessions: [],
    orphanedSessions: [],
    leftoverCleanupAgents: [],
    titleRecords: {
      [staleKey]: { phase: 'settled', title: 'Stale title' },
      [liveKey]: { phase: 'settled', title: 'Live title' },
    },
  };
  localStorage.setItem(
    `${EXISTING_DRAFT_STORAGE_PREFIX}${staleKey}`,
    JSON.stringify({ text: 'Unsent draft for deleted session', updatedAt: 150 }),
  );
  localStorage.setItem(
    `${EXISTING_DRAFT_STORAGE_PREFIX}${liveKey}`,
    JSON.stringify({ text: 'Unsent draft for live session', updatedAt: 200 }),
  );
  vi.mocked(ipc.getSessionSeen).mockResolvedValue(seen);
  vi.mocked(ipc.loadLocalSessionState).mockResolvedValue(localState);
  return { staleKey, liveKey };
}

describe('session metadata pruning uses per-agent hasMoreByAgent', () => {
  it('prunes stale seen markers, title records, and drafts for a native agent with >= 100 sessions when hasMore is false', async () => {
    const { staleKey, liveKey } = seedStaleMetadata();
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: makeSessions(120),
      errors: [],
      hasMoreByAgent: { 'local-root': false },
      health: HEALTH,
    });

    app = mount(App, { target: document.body });
    await settle();
    // Advance past the 250ms local-state and 400ms seen-marker save debounces.
    await vi.advanceTimersByTimeAsync(500);
    await settle();

    // Draft for deleted session was pruned from localStorage; live session draft survived.
    expect(localStorage.getItem(`${EXISTING_DRAFT_STORAGE_PREFIX}${staleKey}`)).toBeNull();
    expect(localStorage.getItem(`${EXISTING_DRAFT_STORAGE_PREFIX}${liveKey}`)).not.toBeNull();

    // Seen markers persisted without the deleted session.
    const seenCalls = vi.mocked(ipc.saveSessionSeen).mock.calls;
    expect(seenCalls.length).toBeGreaterThan(0);
    const savedSeen = seenCalls[seenCalls.length - 1][0];
    expect(staleKey in savedSeen).toBe(false);
    expect(liveKey in savedSeen).toBe(true);

    // Title record deletion was persisted via patchLocalSessionState.
    const patchCalls = vi.mocked(ipc.patchLocalSessionState).mock.calls;
    expect(
      patchCalls.some(([patch]) => patch.removeTitleRecords?.includes(staleKey)),
    ).toBe(true);
  });

  it('preserves stale metadata for a native agent with >= 100 sessions when hasMore is true', async () => {
    const { staleKey, liveKey } = seedStaleMetadata();
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: makeSessions(120),
      errors: [],
      hasMoreByAgent: { 'local-root': true },
      health: HEALTH,
    });

    app = mount(App, { target: document.body });
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    await settle();

    // Drafts for both sessions survive because the list was truncated.
    expect(localStorage.getItem(`${EXISTING_DRAFT_STORAGE_PREFIX}${staleKey}`)).not.toBeNull();
    expect(localStorage.getItem(`${EXISTING_DRAFT_STORAGE_PREFIX}${liveKey}`)).not.toBeNull();

    // Seen markers keep the off-page session.
    const seenCalls = vi.mocked(ipc.saveSessionSeen).mock.calls;
    expect(seenCalls.length).toBeGreaterThan(0);
    const savedSeen = seenCalls[seenCalls.length - 1][0];
    expect(staleKey in savedSeen).toBe(true);
    expect(liveKey in savedSeen).toBe(true);

    // Title record was not removed.
    const patchCalls = vi.mocked(ipc.patchLocalSessionState).mock.calls;
    expect(
      patchCalls.some(([patch]) => patch.removeTitleRecords?.includes(staleKey)),
    ).toBe(false);
  });
});
