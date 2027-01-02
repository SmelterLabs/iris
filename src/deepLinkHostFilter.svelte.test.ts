// @vitest-environment jsdom
/**
 * Temporary in-memory host widening (deep links, startup agent) must reveal sessions on
 * another host without overwriting the user's saved `ui.hostFilter` preference when
 * unrelated UI preferences are saved afterwards, while explicit user host choices clear
 * the override and persist normally.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import * as folderIpc from './lib/projectFolderIpc';
import * as sandboxesIpc from './lib/sandboxesIpc';
import * as workspaceIpc from './lib/settings/workspaceIpc';
import * as transport from './lib/transport';
import type {
  AppBootstrap,
  DeepLinkTarget,
  HostHealthStatus,
  IrisConfig,
  SessionSummary,
  UiPreferences,
} from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/projectFolderIpc', { spy: true });
vi.mock('./lib/sandboxesIpc', { spy: true });
vi.mock('./lib/settings/workspaceIpc', { spy: true });
vi.mock('./lib/transport', { spy: true });

const HEALTH_LOCAL: HostHealthStatus = {
  hostId: 'host-local',
  name: 'Local Host',
  baseUrl: 'http://127.0.0.1:8642',
  online: true,
  status: 'ok',
  version: '1.0.0',
  gatewayState: null,
  activeRuns: 0,
  latencyMs: 4,
  hasSecret: true,
  error: null,
};

const HEALTH_REMOTE: HostHealthStatus = {
  hostId: 'host-remote',
  name: 'Remote Host',
  baseUrl: 'https://remote.example.test:9120',
  online: true,
  status: 'ok',
  version: '1.0.0',
  gatewayState: null,
  activeRuns: 0,
  latencyMs: 18,
  hasSecret: true,
  error: null,
};

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-local',
    title: 'Local chat',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'test',
    preview: 'Local reply',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 100,
    updatedAt: 200,
    messageCount: 2,
    source: 'api_server',
    ...overrides,
  };
}

const LOCAL_SESSION = makeSession();
const REMOTE_SESSION = makeSession({
  id: 'sess-remote',
  title: 'Remote deep-linked chat',
  hostId: 'host-remote',
  agentId: 'agent-gamma',
  agentName: 'Gamma',
  preview: 'Remote reply',
  updatedAt: 300,
});

let app: ReturnType<typeof mount> | null = null;
let baseBootstrap: AppBootstrap;
let triggerDeepLink: ((target: DeepLinkTarget) => void) | null = null;
let triggerConfigChanged: ((config: IrisConfig) => void) | null = null;

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  }
}

function twoHostConfig(uiOverrides: Partial<UiPreferences> = {}): IrisConfig {
  return {
    ...baseBootstrap.config,
    hosts: [
      {
        id: 'host-local',
        name: 'Local Host',
        baseUrl: 'http://127.0.0.1:8642',
        secretRef: 'iris:host:host-local',
      },
      {
        id: 'host-remote',
        name: 'Remote Host',
        baseUrl: 'https://remote.example.test:9120',
        secretRef: 'iris:host:host-remote',
      },
    ],
    agents: [
      {
        id: 'agent-alpha',
        hostId: 'host-local',
        profile: null,
        name: 'Alpha',
        color: '#6366f1',
        defaultProject: null,
      },
      {
        id: 'agent-gamma',
        hostId: 'host-remote',
        profile: null,
        name: 'Gamma',
        color: '#10b981',
        defaultProject: null,
      },
    ],
    ui: {
      ...baseBootstrap.config.ui,
      hostFilter: 'host-local',
      ...uiOverrides,
    },
  };
}

function hostStripPills(): HTMLButtonElement[] {
  const strip = document.querySelector('[data-host-filter]');
  return strip ? [...strip.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')] : [];
}

function findHostPill(prefix: string): HTMLButtonElement {
  const pill = hostStripPills().find((b) =>
    (b.textContent?.replace(/\s+/g, ' ').trim() ?? '').startsWith(prefix),
  );
  if (!pill) throw new Error(`Host pill "${prefix}" not found`);
  return pill;
}

function pressedHostPills(): string[] {
  return hostStripPills()
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent?.replace(/\s+/g, ' ').trim() ?? '');
}

function clickEl(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  flushSync();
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
  window.history.replaceState(null, '', '/');
  triggerDeepLink = null;
  triggerConfigChanged = null;

  const actual = await vi.importActual<typeof ipc>('./lib/ipc');
  baseBootstrap = await actual.getAppBootstrap();

  vi.mocked(transport.isTauriRuntime).mockReturnValue(true);
  vi.mocked(transport.isWebBackendRuntime).mockReturnValue(false);
  vi.mocked(transport.isPreviewRuntime).mockReturnValue(false);
  vi.mocked(transport.listenEvent).mockResolvedValue(() => {});

  vi.mocked(ipc.getAppBootstrap).mockImplementation(async () => ({
    ...baseBootstrap,
    config: twoHostConfig(),
  }));
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([HEALTH_LOCAL, HEALTH_REMOTE]);
  vi.mocked(ipc.listAllSessions).mockImplementation(async (_query, hostId) => {
    if (hostId === 'host-local') {
      return { sessions: [LOCAL_SESSION], errors: [], health: HEALTH_LOCAL };
    }
    if (hostId === 'host-remote') {
      return { sessions: [REMOTE_SESSION], errors: [], health: HEALTH_REMOTE };
    }
    return { sessions: [LOCAL_SESSION, REMOTE_SESSION], errors: [], health: HEALTH_LOCAL };
  });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({
    messages: [
      { id: 1, role: 'user', content: 'Hello', timestamp: 100 },
      { id: 2, role: 'assistant', content: 'Hi from remote.', timestamp: 101 },
    ],
    total: 2,
    hasMore: false,
  });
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
  vi.mocked(ipc.saveUiPreferences).mockImplementation(async (ui) => ui as UiPreferences);
  vi.mocked(ipc.watchSession).mockResolvedValue(true);
  vi.mocked(ipc.listenHostLinkReady).mockResolvedValue(() => {});
  vi.mocked(ipc.listenDeepLink).mockImplementation(async (handler) => {
    triggerDeepLink = handler;
    return () => {};
  });
  vi.mocked(folderIpc.listenFolderDrops).mockResolvedValue(() => {});
  vi.mocked(workspaceIpc.listenConfigChanged).mockImplementation(async (handler) => {
    triggerConfigChanged = handler;
    return () => {};
  });
  vi.mocked(sandboxesIpc.listSandboxes).mockResolvedValue([]);
  vi.mocked(sandboxesIpc.listenSandboxesChanged).mockResolvedValue(() => {});
});

afterEach(async () => {
  if (app) await unmount(app);
  app = null;
  document.body.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('deep-link host widening preserves saved ui.hostFilter', () => {
  it('reveals a deep-linked session on another host without overwriting saved hostFilter on later UI saves', async () => {
    app = mount(App, { target: document.body });
    await settle();

    // Initially filtered to the saved host (`host-local`), so the remote session is hidden.
    expect(pressedHostPills()).toEqual(['Local Host 4ms']);
    expect(document.body.textContent).toContain('Local chat');
    expect(document.body.textContent).not.toContain('Remote deep-linked chat');

    vi.mocked(ipc.saveUiPreferences).mockClear();

    // Open a deep link targeting a session on `host-remote`.
    triggerDeepLink?.({
      sessionId: 'sess-remote',
      agentId: 'agent-gamma',
      host: 'host-remote',
      profile: null,
    });
    await settle();

    // View widens to All hosts so the remote session is visible and selected, with no UI write.
    expect(pressedHostPills()).toEqual(['All']);
    expect(document.body.textContent).toContain('Remote deep-linked chat');
    expect(ipc.saveUiPreferences).not.toHaveBeenCalled();

    // Perform an unrelated UI preference save (toggle sidebar collapsed).
    const sidebarToggle = document.querySelector<HTMLButtonElement>('button[aria-label*="sidebar" i]')!;
    expect(sidebarToggle).not.toBeNull();
    clickEl(sidebarToggle);
    await settle();

    // The unrelated UI save persists the sidebar change while keeping the saved `hostFilter` intact.
    expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
    const savedUi = vi.mocked(ipc.saveUiPreferences).mock.calls[0][0];
    expect(savedUi.sidebarCollapsed).toBe(true);
    expect(savedUi.hostFilter).toBe('host-local');

    // Effective host view remains widened so the revealed session stays visible.
    expect(pressedHostPills()).toEqual(['All']);
  });

  it('clears the widening override and persists when the user explicitly picks another host or All', async () => {
    app = mount(App, { target: document.body });
    await settle();

    triggerDeepLink?.({
      sessionId: 'sess-remote',
      agentId: 'agent-gamma',
      host: 'host-remote',
      profile: null,
    });
    await settle();
    expect(pressedHostPills()).toEqual(['All']);
    vi.mocked(ipc.saveUiPreferences).mockClear();

    // Explicitly clicking All clears the transient override and persists `hostFilter: null`.
    clickEl(findHostPill('All'));
    await settle();
    expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ipc.saveUiPreferences).mock.calls[0][0].hostFilter).toBeNull();

    // Explicitly clicking Remote Host persists `hostFilter: 'host-remote'`.
    vi.mocked(ipc.saveUiPreferences).mockClear();
    clickEl(findHostPill('Remote Host'));
    await settle();
    expect(pressedHostPills()).toEqual(['Remote Host 18ms']);
    expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ipc.saveUiPreferences).mock.calls[0][0].hostFilter).toBe('host-remote');
  });

  it('narrows back to the saved host without overwriting it when clicking the saved host pill after widening', async () => {
    app = mount(App, { target: document.body });
    await settle();

    triggerDeepLink?.({
      sessionId: 'sess-remote',
      agentId: 'agent-gamma',
      host: 'host-remote',
      profile: null,
    });
    await settle();
    expect(pressedHostPills()).toEqual(['All']);
    vi.mocked(ipc.saveUiPreferences).mockClear();

    // Clicking the saved host pill returns to Local Host (no redundant write needed).
    clickEl(findHostPill('Local Host'));
    await settle();
    expect(pressedHostPills()).toEqual(['Local Host 4ms']);
    expect(ipc.saveUiPreferences).not.toHaveBeenCalled();

    // Clicking Remote Host afterwards persists the explicit change normally.
    clickEl(findHostPill('Remote Host'));
    await settle();
    expect(pressedHostPills()).toEqual(['Remote Host 18ms']);
    expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ipc.saveUiPreferences).mock.calls[0][0].hostFilter).toBe('host-remote');
  });

  it('keeps the widened view and saved hostFilter across unrelated config-changed events', async () => {
    app = mount(App, { target: document.body });
    await settle();

    triggerDeepLink?.({
      sessionId: 'sess-remote',
      agentId: 'agent-gamma',
      host: 'host-remote',
      profile: null,
    });
    await settle();
    expect(pressedHostPills()).toEqual(['All']);
    vi.mocked(ipc.saveUiPreferences).mockClear();

    // An unrelated config change arrives with the same saved `ui.hostFilter`.
    triggerConfigChanged?.(twoHostConfig());
    await settle();

    expect(pressedHostPills()).toEqual(['All']);
    expect(ipc.saveUiPreferences).not.toHaveBeenCalled();
  });

  it('keeps saved hostFilter intact when startupAgentId widens the host view in memory', async () => {
    vi.mocked(ipc.getAppBootstrap).mockImplementation(async () => ({
      ...baseBootstrap,
      config: twoHostConfig({
        hostFilter: 'host-local',
        startupAgentId: 'agent-gamma',
      }),
    }));

    app = mount(App, { target: document.body });
    await settle();

    // Startup agent lives on `host-remote`, so startup widens the host view to All in memory.
    expect(pressedHostPills()).toEqual(['All']);
    vi.mocked(ipc.saveUiPreferences).mockClear();

    // An unrelated UI save must still persist `hostFilter: 'host-local'`.
    const sidebarToggle = document.querySelector<HTMLButtonElement>('button[aria-label*="sidebar" i]')!;
    clickEl(sidebarToggle);
    await settle();

    expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ipc.saveUiPreferences).mock.calls[0][0].hostFilter).toBe('host-local');
  });

  it('does not send hostFilter: null from a web client when saving another shared preference after widening', async () => {
    vi.mocked(transport.isTauriRuntime).mockReturnValue(false);
    vi.mocked(transport.isWebBackendRuntime).mockReturnValue(true);
    window.history.replaceState(null, '', '/session/sess-remote?agent=agent-gamma');

    app = mount(App, { target: document.body });
    await settle();

    expect(pressedHostPills()).toEqual(['All']);
    expect(document.body.textContent).toContain('Remote deep-linked chat');
    vi.mocked(ipc.saveUiPreferences).mockClear();

    // Toggle a shared preference (collapse the Pinned section in the sidebar).
    const pinnedHeading = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Pinned'),
    )!;
    expect(pinnedHeading).not.toBeNull();
    clickEl(pinnedHeading);
    await settle();

    expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
    const savedDiff = vi.mocked(ipc.saveUiPreferences).mock.calls[0][0];
    expect(savedDiff.collapsedGroups).toContain('section:pinned');
    expect('hostFilter' in savedDiff).toBe(false);
  });
});
