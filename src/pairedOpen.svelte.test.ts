// @vitest-environment jsdom
/**
 * First opening after pairing a phone/browser:
 * - First opening opens the ordinary chat with the most recent activity (skipping archived,
 *   sub-agent and scheduled-job chats), loaded and ready to continue.
 * - Second opening on that device behaves as today (new-chat screen), and the desktop app
 *   is never affected.
 * - An address that names a chat or a notification/deep link wins over the latest chat.
 * - An empty list shows the new-chat screen without waiting for the timeout.
 * - A late list (connecting gateway) waits briefly and opens when it arrives, or falls back
 *   to the new-chat screen after the wait; it never jumps away once the user starts typing or
 *   opens something.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import { PAIRED_FIRST_OPEN_KEY, PAIRED_OPEN_WAIT_MS } from './lib/pairedOpen';
import * as folderIpc from './lib/projectFolderIpc';
import * as sandboxesIpc from './lib/sandboxesIpc';
import * as workspaceIpc from './lib/settings/workspaceIpc';
import * as transport from './lib/transport';
import type { AppBootstrap, DeepLinkTarget, HostHealthStatus, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/projectFolderIpc', { spy: true });
vi.mock('./lib/sandboxesIpc', { spy: true });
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

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Sample chat',
    hostId: 'local',
    agentId: 'local-root',
    agentName: 'Primary',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'test',
    preview: 'Latest assistant reply',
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

const onlineHealth: HostHealthStatus = {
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
};

let app: ReturnType<typeof mount> | null = null;
let baseBootstrap: AppBootstrap;
let triggerHostLinkReady: ((event: ipc.GatewayPushEvent) => void) | null = null;
let triggerDeepLink: ((target: DeepLinkTarget) => void) | null = null;

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  }
}

function openChatHeading(): string {
  return document.querySelector('[data-chat-header-row] h1, [data-chat-title]')?.textContent?.trim() ?? '';
}

function composerPlaceholder(): string {
  return document.querySelector<HTMLTextAreaElement>('textarea')?.placeholder ?? '';
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  triggerHostLinkReady = null;
  triggerDeepLink = null;

  const actual = await vi.importActual<typeof ipc>('./lib/ipc');
  baseBootstrap = await actual.getAppBootstrap();
  vi.mocked(transport.isTauriRuntime).mockReturnValue(false);
  vi.mocked(transport.isPreviewRuntime).mockReturnValue(false);
  vi.mocked(transport.listenEvent).mockResolvedValue(() => {});
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(baseBootstrap);
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([onlineHealth]);
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [], errors: [], health: onlineHealth });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({
    messages: [
      { id: 1, role: 'user', content: 'Hello from phone', timestamp: 100 },
      { id: 2, role: 'assistant', content: 'Ready to continue.', timestamp: 101 },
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
  vi.mocked(ipc.listenHostLinkReady).mockImplementation(async (handler) => {
    triggerHostLinkReady = handler;
    return () => {};
  });
  vi.mocked(ipc.listenDeepLink).mockImplementation(async (handler) => {
    triggerDeepLink = handler;
    return () => {};
  });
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
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('opening the latest chat after pairing a phone/browser', () => {
  it('opens the most recently active ordinary chat on first opening, skipping archived, sub-agent and scheduled chats', async () => {
    const older = makeSession({ id: 'sess-older', title: 'Older chat', updatedAt: 200 });
    const latest = makeSession({ id: 'sess-latest', title: 'Latest real chat', updatedAt: 400 });
    const archived = makeSession({ id: 'sess-arch', title: 'Archived chat', archived: true, updatedAt: 900 });
    const subagent = makeSession({ id: 'sess-sub', title: 'Subagent worker', source: 'subagent', updatedAt: 950 });
    const cron = makeSession({ id: 'sess-cron', title: 'Nightly report', source: 'cron', updatedAt: 980 });

    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: [older, latest, archived, subagent, cron],
      errors: [],
      health: onlineHealth,
    });
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    expect(localStorage.getItem(PAIRED_FIRST_OPEN_KEY)).toBeNull();
    expect(ipc.getSessionMessages).toHaveBeenCalledWith('local-root', 'sess-latest', 200);
    expect(document.body.textContent).toContain('Ready to continue.');
    expect(openChatHeading()).toContain('Latest real chat');
  });

  it('opens the new-chat screen as today on a second opening on that device', async () => {
    const latest = makeSession({ id: 'sess-latest', title: 'Latest real chat', updatedAt: 400 });
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: [latest],
      errors: [],
      health: onlineHealth,
    });
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    // First opening consumes the flag and opens the latest chat.
    app = mount(App, { target: document.body });
    await settle();
    expect(openChatHeading()).toContain('Latest real chat');
    await unmount(app);
    app = null;
    document.body.innerHTML = '';
    vi.mocked(ipc.getSessionMessages).mockClear();

    // Second opening has no flag left and shows the empty new-chat screen.
    app = mount(App, { target: document.body });
    await settle();
    expect(ipc.getSessionMessages).not.toHaveBeenCalled();
    expect(composerPlaceholder()).toContain('Message');
    expect(document.querySelector('[data-paired-opening]')).toBeNull();
  });

  it('never opens the latest chat in the desktop app even if storage holds the flag', async () => {
    vi.mocked(transport.isTauriRuntime).mockReturnValue(true);
    vi.mocked(transport.hasBackendRuntime).mockReturnValue(false);
    const latest = makeSession({ id: 'sess-latest', title: 'Latest real chat', updatedAt: 400 });
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: [latest],
      errors: [],
      health: onlineHealth,
    });
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    expect(ipc.getSessionMessages).not.toHaveBeenCalled();
    expect(composerPlaceholder()).toContain('Message');
  });

  it('lets an address that names a chat win over the latest chat', async () => {
    const older = makeSession({ id: 'sess-named', title: 'Named chat', updatedAt: 150 });
    const latest = makeSession({ id: 'sess-latest', title: 'Latest real chat', updatedAt: 500 });
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: [older, latest],
      errors: [],
      health: onlineHealth,
    });
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');
    window.history.replaceState(null, '', '/session/sess-named?agent=local-root');

    app = mount(App, { target: document.body });
    await settle();

    expect(ipc.getSessionMessages).toHaveBeenCalledWith('local-root', 'sess-named', 200);
    expect(openChatHeading()).toContain('Named chat');
  });

  it('lets a notification or deep link win over the latest chat', async () => {
    const older = makeSession({ id: 'sess-alert', title: 'Notified chat', updatedAt: 150 });
    const latest = makeSession({ id: 'sess-latest', title: 'Latest real chat', updatedAt: 500 });
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: [older, latest],
      errors: [],
      health: onlineHealth,
    });
    vi.mocked(ipc.takePendingDeepLink).mockResolvedValue({
      sessionId: 'sess-alert',
      agentId: 'local-root',
      host: null,
      profile: null,
    });
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    expect(ipc.getSessionMessages).toHaveBeenCalledWith('local-root', 'sess-alert', 200);
    expect(openChatHeading()).toContain('Notified chat');
  });

  it('shows the new-chat screen immediately when there are no chats at all', async () => {
    vi.mocked(ipc.listAllSessions).mockResolvedValue({
      sessions: [],
      errors: [],
      health: onlineHealth,
    });
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    expect(document.querySelector('[data-paired-opening]')).toBeNull();
    expect(composerPlaceholder()).toContain('Message');
  });

  it('waits briefly when a gateway is connecting and opens the latest chat when it arrives in time', async () => {
    const latest = makeSession({ id: 'sess-late', title: 'Late arriving chat', updatedAt: 500 });
    let connected = false;
    vi.mocked(ipc.listAllSessions).mockImplementation(async () =>
      connected
        ? { sessions: [latest], errors: [], health: onlineHealth }
        : {
            sessions: [],
            errors: [{ agentId: 'local-root', hostId: 'local', agentName: 'Primary', message: 'Gateway connecting' }],
            health: { ...onlineHealth, online: false, status: 'offline' },
          },
    );
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    // Still waiting for the connecting gateway.
    expect(document.querySelector('[data-paired-opening]')).not.toBeNull();
    expect(ipc.getSessionMessages).not.toHaveBeenCalled();

    // Gateway connects within the brief wait window.
    await vi.advanceTimersByTimeAsync(1_000);
    connected = true;
    triggerHostLinkReady?.({ hostId: 'local' });
    await vi.advanceTimersByTimeAsync(100);
    await settle();

    expect(document.querySelector('[data-paired-opening]')).toBeNull();
    expect(ipc.getSessionMessages).toHaveBeenCalledWith('local-root', 'sess-late', 200);
    expect(openChatHeading()).toContain('Late arriving chat');
  });

  it('shows the new-chat screen after the brief wait and never jumps away when a late list arrives afterward', async () => {
    const lateList = deferred<{ sessions: SessionSummary[]; errors: []; health: HostHealthStatus }>();
    vi.mocked(ipc.listAllSessions).mockImplementation(() => lateList.promise);
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    expect(document.querySelector('[data-paired-opening]')).not.toBeNull();

    // Brief wait elapses: falls back to the new-chat screen.
    await vi.advanceTimersByTimeAsync(PAIRED_OPEN_WAIT_MS);
    await settle();
    expect(document.querySelector('[data-paired-opening]')).toBeNull();
    const box = document.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(box).not.toBeNull();

    // User starts typing in the new chat.
    box.value = 'Draft I already started';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Late session list arrives after the timeout — must never jump away.
    lateList.resolve({
      sessions: [makeSession({ id: 'sess-late', title: 'Late chat', updatedAt: 900 })],
      errors: [],
      health: onlineHealth,
    });
    await settle();

    expect(ipc.getSessionMessages).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Draft I already started');
  });

  it('never jumps away if the user starts a new chat or opens something while waiting for a late list', async () => {
    const lateList = deferred<{ sessions: SessionSummary[]; errors: []; health: HostHealthStatus }>();
    vi.mocked(ipc.listAllSessions).mockImplementation(() => lateList.promise);
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    const startNewBtn = document.querySelector<HTMLButtonElement>('[data-paired-opening] button')!;
    expect(startNewBtn).not.toBeNull();
    startNewBtn.click();
    await settle();

    // User is now in a new chat and starts typing before the late list arrives.
    const box = document.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(box).not.toBeNull();
    box.value = 'Typing before list arrives';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    lateList.resolve({
      sessions: [makeSession({ id: 'sess-late', title: 'Late chat', updatedAt: 900 })],
      errors: [],
      health: onlineHealth,
    });
    await settle();

    expect(ipc.getSessionMessages).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Typing before list arrives');
  });

  it('cancels waiting immediately if a live deep link or notification arrives during the wait', async () => {
    const lateList = deferred<{ sessions: SessionSummary[]; errors: []; health: HostHealthStatus }>();
    const notified = makeSession({ id: 'sess-notified', title: 'Notification chat', updatedAt: 100 });
    const latest = makeSession({ id: 'sess-latest', title: 'Latest chat', updatedAt: 900 });
    vi.mocked(ipc.listAllSessions).mockImplementation(() => lateList.promise);
    vi.mocked(ipc.getSession).mockResolvedValue(notified);
    localStorage.setItem(PAIRED_FIRST_OPEN_KEY, '1');

    app = mount(App, { target: document.body });
    await settle();

    triggerDeepLink?.({ sessionId: 'sess-notified', agentId: 'local-root', host: null, profile: null });
    lateList.resolve({ sessions: [notified, latest], errors: [], health: onlineHealth });
    await settle();

    expect(ipc.getSessionMessages).toHaveBeenCalledWith('local-root', 'sess-notified', 200);
    expect(openChatHeading()).toContain('Notification chat');
  });
});
