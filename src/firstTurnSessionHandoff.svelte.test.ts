// @vitest-environment jsdom
/** First-turn creation and fork handoff: no duplicate sidebar rows across concurrent pushes, refreshes, or failures. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import type { AppBootstrap, SessionSummary } from './lib/types';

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
    ],
    agents: [
      {
        id: 'agent-alpha',
        hostId: 'host-local',
        profile: null,
        name: 'Alpha',
        color: '#6366f1',
        defaultProject: '/workspace/demo-app',
      },
    ],
    projects: [{ id: 'proj-demo', name: 'Demo App', path: '/workspace/demo-app' }],
    ui: {
      groupBy: 'updated',
      orderBy: 'updated',
      orderDirection: 'desc',
      density: 'comfortable',
      projectOrder: [],
    },
  },
};

function makeSession(over: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    title: 'Untitled session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    projectInferred: false,
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    gitRepoRoot: '/workspace/demo-app',
    model: 'model-default',
    provider: 'prov-a',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    messageCount: 0,
    source: 'api_server',
    titleOrigin: 'none',
    titleSource: null,
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let app: ReturnType<typeof mount>;
let pushSessionsChanged: (event: ipc.GatewayPushEvent) => void;
let store: Map<string, SessionSummary>;
let seqCounter = 0;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

function sidebarRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-session-row]')];
}

function sidebarTitles(): string[] {
  return sidebarRows().map(
    (el) => el.querySelector('span.truncate.block')?.textContent?.trim() ?? el.textContent?.trim() ?? '',
  );
}

function pushChanged(sessionIds: string[], deletedIds: string[] = []) {
  pushSessionsChanged({
    hostId: 'host-local',
    type: 'sessions.changed',
    changes: [
      {
        profile: 'default',
        seq: ++seqCounter,
        session_ids: sessionIds,
        deleted_ids: deletedIds,
        full_refresh: false,
      },
    ],
  });
}

async function startNewAndSend(text: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }));
  await settle(20);
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle(10);
}

async function pickNonDefaultModelWithEffort() {
  const trigger = document.querySelector<HTMLButtonElement>('[data-model-picker-trigger]');
  if (!trigger) throw new Error('Model picker button not found');
  trigger.click();
  await settle(20);
  const panel = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]');
  if (!panel) throw new Error('Model picker dialog not found');
  for (const header of panel.querySelectorAll<HTMLElement>('button[aria-expanded="false"]')) {
    header.click();
  }
  flushSync();
  const modelLabel = panel.querySelector<HTMLElement>('[data-model-id="model-pro"]');
  const row = modelLabel?.closest<HTMLElement>('[data-picker-row]');
  // Pick an explicit reasoning effort on model-pro so setSessionModel failure aborts the first-turn send.
  const highBtn = row?.querySelector<HTMLButtonElement>('[data-level="high"]');
  if (highBtn) {
    highBtn.click();
  } else {
    const modelBtn = modelLabel?.closest<HTMLButtonElement>('button');
    if (!modelBtn) throw new Error('model-pro option not found');
    modelBtn.click();
    await settle(20);
    trigger.click();
    await settle(20);
    document.querySelector<HTMLButtonElement>('[data-picker-effort] [data-level="high"]')?.click();
  }
  await settle(20);
}

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  seqCounter = 0;
  store = new Map([
    [
      'agent-alpha:s-existing',
      makeSession({
        id: 's-existing',
        title: 'Existing Chat',
        titleOrigin: 'gateway',
        titleSource: 'user',
        messageCount: 4,
        updatedAt: 900,
      }),
    ],
  ]);

  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(bootstrap);
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([
    {
      hostId: 'host-local',
      name: 'Local',
      baseUrl: 'http://127.0.0.1:8642',
      online: true,
      status: 'online',
      version: '1.0',
      gatewayState: 'ready',
      activeRuns: 0,
      latencyMs: 1,
      hasSecret: true,
      error: null,
    },
  ]);
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({
    sessions: [...store.values()].map((s) => ({ ...s })),
    errors: [],
    approvals: [],
  }));
  vi.mocked(ipc.getSession).mockImplementation(async (agentId, sessionId) => {
    const found = store.get(`${agentId}:${sessionId}`);
    if (!found) throw new Error(`gateway refused: Session not found (/api/sessions/${sessionId})`);
    return { ...found };
  });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({ data: [] });
  vi.mocked(ipc.getModelOptions).mockResolvedValue({
    model: 'model-default',
    provider: 'prov-a',
    providers: [
      {
        slug: 'prov-a',
        name: 'Provider A',
        isCurrent: true,
        isUserDefined: false,
        authenticated: true,
        models: ['model-default', 'model-pro'],
        featuredModels: ['model-default', 'model-pro'],
        capabilities: {
          'model-pro': {
            reasoning: true,
            reasoning_efforts: ['low', 'medium', 'high'],
          },
        },
      },
    ],
  });
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({ approvals: [], coverage: [] });
  vi.mocked(ipc.listRunningSessions).mockResolvedValue([]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [], errors: [] });
  vi.mocked(ipc.getTitleCapabilities).mockResolvedValue({
    available: false,
    bridgeAvailable: false,
    nativeEnabled: false,
    nativeModel: false,
  });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.listenSessionsChanged).mockImplementation(async (fn) => {
    pushSessionsChanged = fn;
    return () => {};
  });
  vi.mocked(ipc.deleteSession).mockImplementation(async (agentId, sessionId) => {
    store.delete(`${agentId}:${sessionId}`);
  });

  app = mount(App, { target: document.body });
  await settle(50);
  // Open the existing session first so Ctrl+N opens a fresh pending session cleanly.
  sidebarRows()[0]?.querySelector('button')?.click();
  await settle(50);
  vi.mocked(ipc.getSession).mockClear();
  vi.mocked(ipc.listAllSessions).mockClear();
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('shows only one row when sessions.changed and refreshAll arrive between createSession and requestRun completion', async () => {
  const createdSession = makeSession({
    id: 's-created-1',
    title: 'Untitled session',
    model: 'model-default',
    provider: 'prov-a',
    updatedAt: 1200,
    messageCount: 0,
  });
  const modelGate = deferred<unknown>();
  const runGate = deferred<{ runId: string; status: string; inputText: string; images: [] }>();

  vi.mocked(ipc.createSession).mockImplementation(async () => {
    store.set('agent-alpha:s-created-1', createdSession);
    return { ...createdSession };
  });
  vi.mocked(ipc.setSessionModel).mockImplementation(() => modelGate.promise);
  vi.mocked(sendTurn).mockImplementation(() => runGate.promise);

  // Start new session, select non-default model so setSessionModel runs, and send first turn.
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }));
  await settle(20);
  await pickNonDefaultModelWithEffort();
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = 'Plan the launch';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle(10);

  expect(ipc.createSession).toHaveBeenCalledTimes(1);
  expect(ipc.setSessionModel).toHaveBeenCalledTimes(1);
  expect(sidebarRows()).toHaveLength(2); // Existing Chat + 1 pending row

  // 1. Gateway pushes sessions.changed for the newly created session while setSessionModel is still pending.
  pushChanged(['s-created-1']);
  await settle(300);

  expect(ipc.getSession).not.toHaveBeenCalledWith('agent-alpha', 's-created-1');
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  // 2. A concurrent full refreshAll() also returns s-created-1 while requestRun is pending.
  modelGate.resolve({});
  await settle(10);
  expect(sendTurn).toHaveBeenCalledTimes(1);

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
  await settle(50);

  expect(ipc.listAllSessions).toHaveBeenCalledTimes(1);
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  // 3. Complete requestRun: pending placeholder cleanly swaps to the single real session row.
  runGate.resolve({ runId: 'run-1', status: 'running', inputText: 'Plan the launch', images: [] });
  await settle(50);

  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles()).toContain('Existing Chat');
  expect(sidebarTitles().filter((t) => t !== 'Existing Chat')).toHaveLength(1);

  // 4. Subsequent sessions.changed after promotion updates the single real row in place.
  store.set(
    'agent-alpha:s-created-1',
    makeSession({
      id: 's-created-1',
      title: 'Launch Plan',
      titleOrigin: 'gateway',
      titleSource: 'user',
      updatedAt: 1250,
      messageCount: 2,
    }),
  );
  pushChanged(['s-created-1']);
  await settle(300);

  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles()).toContain('Launch Plan');
});

it('holds back fast pushes and refreshes while createSession is still in flight and releases unrelated rows', async () => {
  const createdSession = makeSession({
    id: 's-fast-push',
    title: 'Untitled session',
    updatedAt: 1300,
    messageCount: 0,
  });
  const unrelatedEmpty = makeSession({
    id: 's-other-client',
    title: 'Untitled session',
    updatedAt: 1290,
    messageCount: 0,
  });
  const createGate = deferred<SessionSummary>();
  const runGate = deferred<{ runId: string; status: string; inputText: string; images: [] }>();

  vi.mocked(ipc.createSession).mockImplementation(() => {
    // Gateway writes the session and pushes sessions.changed BEFORE createSession RPC resolves!
    store.set('agent-alpha:s-fast-push', createdSession);
    store.set('agent-alpha:s-other-client', unrelatedEmpty);
    pushChanged(['s-fast-push', 's-other-client']);
    return createGate.promise;
  });
  vi.mocked(sendTurn).mockImplementation(() => runGate.promise);

  await startNewAndSend('Fast push race');

  // Targeted push fires BEFORE createSession resolves: sidebar must STILL show only 1 Untitled row.
  await settle(300);
  expect(ipc.getSession).toHaveBeenCalledWith('agent-alpha', 's-fast-push');
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  // A full refreshAll() arriving BEFORE createSession resolves must also show only 1 Untitled row.
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
  await settle(50);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(1);
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  // Now createSession resolves with s-fast-push: s-fast-push stays staged while s-other-client is released.
  createGate.resolve({ ...createdSession });
  await settle(20);

  expect(sidebarRows()).toHaveLength(3); // Existing Chat + our 1 pending row + released s-other-client
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(2);

  // Completing requestRun promotes pending -> real with zero duplicate keys in sessions.
  runGate.resolve({ runId: 'run-fast', status: 'running', inputText: 'Fast push race', images: [] });
  await settle(50);

  expect(sidebarRows()).toHaveLength(3);
  expect(sidebarTitles()).toContain('Existing Chat');
});

it('releases held sessions if createSession fails', async () => {
  const unrelatedEmpty = makeSession({
    id: 's-other-client-fail',
    title: 'Untitled session',
    updatedAt: 1310,
    messageCount: 0,
  });
  const createGate = deferred<SessionSummary>();

  vi.mocked(ipc.createSession).mockImplementation(() => {
    store.set('agent-alpha:s-other-client-fail', unrelatedEmpty);
    pushChanged(['s-other-client-fail']);
    return createGate.promise;
  });

  await startNewAndSend('Create fails');
  await settle(300);
  expect(sidebarRows()).toHaveLength(2);

  createGate.reject(new Error('Gateway create failed'));
  await settle(30);

  // Pending placeholder keeps the draft and the unrelated session is released back to the sidebar.
  expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Create fails');
  expect(sidebarRows()).toHaveLength(3);
});

it('cleans up without leaving an orphan row when setSessionModel fails after createSession', async () => {
  const createdSession = makeSession({
    id: 's-model-fail',
    title: 'Untitled session',
    updatedAt: 1400,
    messageCount: 0,
  });
  const modelGate = deferred<unknown>();
  const deleteGate = deferred<void>();

  vi.mocked(ipc.createSession).mockImplementation(async () => {
    store.set('agent-alpha:s-model-fail', createdSession);
    return { ...createdSession };
  });
  vi.mocked(ipc.setSessionModel).mockImplementation(() => modelGate.promise);
  vi.mocked(ipc.deleteSession).mockImplementation(async (agentId, sessionId) => {
    await deleteGate.promise;
    store.delete(`${agentId}:${sessionId}`);
  });

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }));
  await settle(20);
  await pickNonDefaultModelWithEffort();
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = 'Keep my prompt on model error';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle(10);

  // Reject setSessionModel while deleteSession is slow and gateway pushes + refreshes arrive.
  modelGate.reject(new Error('Model temporarily unavailable'));
  await settle(20);

  expect(ipc.deleteSession).toHaveBeenCalledWith('agent-alpha', 's-model-fail');
  // Pending placeholder stays open with draft intact, and only 1 Untitled session row is shown.
  expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Keep my prompt on model error');
  expect(sidebarRows()).toHaveLength(2);

  // Both targeted push and refreshAll while deleteSession is still in flight must not show an orphan row.
  pushChanged(['s-model-fail']);
  await settle(300);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
  await settle(50);

  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  deleteGate.resolve();
  await settle(50);
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);
});

it('cleans up without leaving an orphan row when requestRun fails and even if deleteSession fails', async () => {
  const createdSession = makeSession({
    id: 's-run-fail',
    title: 'Untitled session',
    updatedAt: 1500,
    messageCount: 0,
  });
  const createGate = deferred<SessionSummary>();

  vi.mocked(ipc.createSession).mockImplementation(() => {
    store.set('agent-alpha:s-run-fail', createdSession);
    pushChanged(['s-run-fail']);
    return createGate.promise;
  });
  vi.mocked(sendTurn).mockRejectedValueOnce(new Error('Gateway overloaded'));
  vi.mocked(ipc.deleteSession).mockRejectedValueOnce(new Error('Gateway unreachable'));

  await startNewAndSend('Keep my prompt on run error');
  // Allow the pre-resolution push to insert s-run-fail before createSession resolves.
  await settle(300);

  createGate.resolve({ ...createdSession });
  await settle(50);

  // Draft is restored in the pending composer and no orphan duplicate row remains.
  expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('Keep my prompt on run error');
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  // Even though deleteSession failed (queued in orphanedSessions), subsequent refreshes and
  // sessions.changed pushes keep it hidden while the gateway still reports it as empty.
  pushChanged(['s-run-fail']);
  await settle(300);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
  await settle(50);

  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Untitled session')).toHaveLength(1);

  // If the gateway actually received the user's message (non-empty), the orphan is no longer hidden.
  store.set(
    'agent-alpha:s-run-fail',
    makeSession({
      id: 's-run-fail',
      title: 'Recovered Conversation',
      titleOrigin: 'gateway',
      titleSource: 'llm',
      updatedAt: 1550,
      messageCount: 2,
    }),
  );
  pushChanged(['s-run-fail']);
  await settle(300);

  expect(sidebarTitles()).toContain('Recovered Conversation');
});

it('refreshes and reveals a restored orphan if launch cleanup discovers it holds messages', async () => {
  await unmount(app);
  document.body.innerHTML = '';

  const orphanSummary = makeSession({
    id: 's-kept-orphan',
    title: 'Untitled session',
    updatedAt: 1580,
    messageCount: 0,
    preview: '',
  });
  store.set('agent-alpha:s-kept-orphan', orphanSummary);
  vi.mocked(ipc.loadLocalSessionState).mockResolvedValueOnce({
    version: 1,
    pendingSessions: [],
    orphanedSessions: [{ agentId: 'agent-alpha', sessionId: 's-kept-orphan' }],
    leftoverCleanupAgents: ['agent-alpha'],
    titleRecords: {},
  });
  vi.mocked(ipc.getSessionMessages).mockImplementation(async (_agentId, sessionId) => {
    if (sessionId === 's-kept-orphan') {
      return { data: [{ id: 1, role: 'user', content: 'Turn that actually landed' }] };
    }
    return { data: [] };
  });

  app = mount(App, { target: document.body });
  await settle(100);

  // Launch cleanup discovered messages in s-kept-orphan, dropped it from orphanedSessions,
  // and refreshed so the session is visible in the sidebar instead of staying hidden.
  expect(ipc.deleteSession).not.toHaveBeenCalledWith('agent-alpha', 's-kept-orphan');
  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles()).toContain('Untitled session');
  expect(sidebarTitles()).toContain('Existing Chat');
});

it('deduplicates forked sessions when sessions.changed pushes the fork before forkSession resolves', async () => {
  // Switch existing session to a read-only source so sending forks it via handleSendTurn.
  store.set(
    'agent-alpha:s-existing',
    makeSession({
      id: 's-existing',
      title: 'Read-only Chat',
      titleOrigin: 'gateway',
      titleSource: 'user',
      source: 'cli',
      messageCount: 4,
      updatedAt: 900,
    }),
  );
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
  await settle(50);

  const forked = makeSession({
    id: 's-forked-1',
    title: 'Read-only Chat',
    titleOrigin: 'gateway',
    titleSource: 'user',
    source: 'api_server',
    messageCount: 4,
    updatedAt: 1600,
  });
  const forkGate = deferred<SessionSummary>();
  vi.mocked(ipc.forkSession).mockImplementation(() => {
    store.set('agent-alpha:s-forked-1', forked);
    pushChanged(['s-forked-1']);
    return forkGate.promise;
  });
  vi.mocked(sendTurn).mockResolvedValueOnce({
    runId: 'run-fork',
    status: 'running',
    inputText: 'Continue in fork',
    images: [],
  });

  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = 'Continue in fork';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle(300);

  // Gateway push already inserted s-forked-1 into sessions before forkSession resolves.
  expect(ipc.getSession).toHaveBeenCalledWith('agent-alpha', 's-forked-1');

  forkGate.resolve({ ...forked });
  await settle(50);

  // Only one row exists (parent replaced, fork deduplicated, zero duplicate keys).
  expect(sidebarRows()).toHaveLength(1);
  expect(sidebarTitles()).toEqual(['Read-only Chat']);
});

it('deduplicates explicit /fork when sessions.changed pushes the fork before forkSession resolves', async () => {
  const forked = makeSession({
    id: 's-forked-cmd',
    title: 'Forked Chat',
    titleOrigin: 'gateway',
    titleSource: 'user',
    messageCount: 4,
    updatedAt: 1700,
  });
  const forkGate = deferred<SessionSummary>();
  vi.mocked(ipc.forkSession).mockImplementation(() => {
    store.set('agent-alpha:s-forked-cmd', forked);
    pushChanged(['s-forked-cmd']);
    return forkGate.promise;
  });

  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = '/fork';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle(300);

  expect(ipc.getSession).toHaveBeenCalledWith('agent-alpha', 's-forked-cmd');

  forkGate.resolve({ ...forked });
  await settle(50);

  expect(sidebarRows()).toHaveLength(2);
  expect(sidebarTitles().filter((t) => t === 'Forked Chat')).toHaveLength(1);
  expect(sidebarTitles()).toContain('Existing Chat');
});
