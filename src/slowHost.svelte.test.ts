// @vitest-environment jsdom
/** A host that is slow or offline holds back nothing of the others, and loses nothing of its own. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { applyLocalStatePatch, writeExistingSessionDraft } from './lib/drafts';
import * as ipc from './lib/ipc';
import type { GatewayPushEvent } from './lib/ipc';
import { listenConfigChanged } from './lib/settings/workspaceIpc';
import type {
  AllSessionsResponse, AppBootstrap, GatewayPendingApproval, HostHealthStatus, IrisConfig,
  LocalSessionState, SeenMarkers, SessionSummary,
} from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/settings/workspaceIpc', { spy: true });

const HOSTS = [
  { id: 'host-far', name: 'Far', baseUrl: 'http://far.example.test:8642', secretRef: 'iris:host:far' },
  { id: 'host-near', name: 'Near', baseUrl: 'http://near.example.test:8642', secretRef: 'iris:host:near' },
];
const AGENTS = [
  { id: 'far', hostId: 'host-far', profile: null, name: 'Far agent', color: '#6366f1', defaultProject: null },
  { id: 'near', hostId: 'host-near', profile: null, name: 'Near agent', color: '#10b981', defaultProject: null },
];
const chat = (agentId: string, id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: `${id} chat`, hostId: `host-${agentId}`, agentId, agentName: agentId, agentColor: '#6366f1',
  projectName: 'Demo', cwd: null, gitBranch: null, model: null, provider: null, preview: '', status: 'idle',
  pinned: false, archived: false, createdAt: 1, updatedAt: 5, messageCount: 2, source: 'api_server', ...over,
});
const health = (hostId: string, online: boolean): HostHealthStatus => ({
  hostId, name: hostId === 'host-far' ? 'Far' : 'Near', baseUrl: '', online, status: online ? 'ok' : 'offline',
  version: '1.0.0', gatewayState: null, activeRuns: 0, latencyMs: 1, hasSecret: true, error: null,
});
const listed = (agentId: string, sessionId: string): GatewayPendingApproval => ({
  agentId, hostId: `host-${agentId}`, sessionId, requestId: `ask-${sessionId}`, runId: null, executionGeneration: 1,
  tool: 'terminal', command: `run ${sessionId}`, description: null, reason: null, choices: ['once', 'deny'],
});
const answer = (agentId: string, sessions: SessionSummary[], approvals: GatewayPendingApproval[] = []): AllSessionsResponse =>
  ({ sessions, errors: [], health: health(`host-${agentId}`, true), approvals });
const offline = (agentId: string): AllSessionsResponse => ({
  sessions: [], health: health(`host-${agentId}`, false), approvals: [],
  errors: [{ hostId: `host-${agentId}`, agentId, agentName: `${agentId} agent`, message: 'timed out' }],
});

let app: ReturnType<typeof mount>;
let push: (event: GatewayPushEvent) => void;
let changeConfig: (config: IrisConfig) => void;
let config: IrisConfig;
/** Questions no host has answered yet, oldest first. */
let open: Array<{ hostId: string; reply: (answer: AllSessionsResponse) => void; fail: (err: Error) => void }>;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}
const asked = (hostId: string) => vi.mocked(ipc.listAllSessions).mock.calls.filter(([, id]) => id === hostId).length;
async function reply(hostId: string, body: AllSessionsResponse) {
  open.splice(open.findIndex((q) => q.hostId === hostId), 1)[0].reply(body);
  await settle();
}
async function changed() {
  push({ type: 'sessions.changed' } as GatewayPushEvent);
  await settle(300);
}
async function start() {
  app = mount(App, { target: document.body });
  await settle();
}
const rows = () => [...document.querySelectorAll('[data-session-row]')].map((el) => /(\w+) chat/.exec(el.textContent!)![1]).sort();
const strip = () => [...document.querySelectorAll('[data-host-filter] button')].slice(1).map((el) => el.textContent!.replace(/\s+/g, ' ').trim());
const retry = () => document.querySelector<HTMLButtonElement>('button[data-retrying]');
const waiting = () => [...document.querySelectorAll('header button')].find((b) => /Pending|Waiting/.test(b.textContent!))?.textContent;

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const sample = (await vi.importActual<typeof ipc>('./lib/ipc').then((m) => m.getAppBootstrap())) as AppBootstrap;
  config = { ...sample.config, hosts: HOSTS, agents: AGENTS };
  open = [];
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue({ ...sample, config });
  vi.mocked(ipc.listAllSessions).mockImplementation((_query, hostId) =>
    new Promise((resolve, reject) => open.push({ hostId: hostId!, reply: resolve, fail: reject })));
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Hello' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenSessionsChanged).mockImplementation(async (fn) => { push = fn; return () => {}; });
  vi.mocked(listenConfigChanged).mockImplementation(async (fn) => { changeConfig = fn; return () => {}; });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('shows a host when it answers, and keeps it up to date while another stays silent', async () => {
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  expect(rows()).toEqual(['one']);
  expect(strip()).toEqual([expect.stringContaining('Near')]);

  for (const id of ['two', 'three', 'four']) {
    await changed();
    await reply('host-near', answer('near', [chat('near', 'one'), chat('near', id)]));
    expect(rows()).toEqual(['one', id].sort());
  }
  expect(asked('host-near')).toBe(4);
  // Each question holds a browser connection for as long as the host is silent.
  expect(asked('host-far')).toBe(1);

  await reply('host-far', answer('far', [chat('far', 'away')]));
  expect(rows()).toEqual(['away', 'four', 'one']);
  // As configured, not in the order they answered.
  expect(strip()).toEqual([expect.stringContaining('Far'), expect.stringContaining('Near')]);
  // What changed meanwhile may be missing from the late answer, so one more question follows.
  await settle(300);
  expect(asked('host-far')).toBe(2);
});

it('keeps the chats of a host that does not answer and names it, and drops what an answered one no longer has', async () => {
  await start();
  await reply('host-far', answer('far', [chat('far', 'away')]));
  await reply('host-near', answer('near', [chat('near', 'one'), chat('near', 'two')]));
  await changed();
  await reply('host-far', offline('far'));
  await reply('host-near', answer('near', [chat('near', 'two')]));
  expect(rows()).toEqual(['away', 'two']);
  expect(strip()).toEqual([expect.stringMatching(/Far.*offline/), expect.stringContaining('Near')]);
  expect(retry()!.parentElement!.textContent).toContain('1 offline (far agent)');

  // The error goes with the answer that ends it, not with one from another host.
  await changed();
  await reply('host-near', answer('near', [chat('near', 'two')]));
  expect(retry()).not.toBeNull();
  await reply('host-far', answer('far', []));
  expect(retry()).toBeNull();
  expect(rows()).toEqual(['two']);
});

it('waits for an offline host on Retry only', async () => {
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  await reply('host-far', offline('far'));
  // The list of an agent without chats would show that it is still loading.
  await changed();
  await reply('host-near', answer('near', []));
  expect(document.querySelector('aside .iris-skeleton')).toBeNull();
  await reply('host-far', offline('far'));

  retry()!.click();
  await settle(1000);
  await reply('host-near', answer('near', []));
  expect(retry()!.dataset.retrying).toBe('true');
  await reply('host-far', offline('far'));
  expect(retry()!.dataset.retrying).toBe('false');
  expect(asked('host-far')).toBe(3);
});

it('asks a host again that came back while an earlier question to it was still open', async () => {
  await start();
  await reply('host-near', answer('near', []));
  await reply('host-far', offline('far'));
  await changed();
  push({ type: 'host.reconnected' } as GatewayPushEvent);
  await settle(300);
  await reply('host-far', offline('far'));
  await reply('host-far', answer('far', [chat('far', 'away')]));
  expect(rows()).toEqual(['away']);
});

it('forgets what it knew of vanished chats only for the host that answered', async () => {
  const marker = { updatedAt: 5, messageCount: 2 };
  const name = { phase: 'settled' as const, title: 'Release notes' };
  let persistedLocalState: LocalSessionState = {
    version: 1,
    pendingSessions: [],
    orphanedSessions: [],
    leftoverCleanupAgents: [],
    titleRecords: { 'far:gone': name, 'near:gone': name },
  };
  vi.mocked(ipc.getSessionSeen).mockResolvedValue({ 'far:gone': marker, 'near:gone': marker, 'near:one': marker });
  writeExistingSessionDraft('far:gone', 'far draft', 10);
  writeExistingSessionDraft('near:gone', 'near draft', 10);
  writeExistingSessionDraft('near:one', 'active draft', 10);
  vi.mocked(ipc.loadLocalSessionState).mockImplementation(async () => structuredClone(persistedLocalState));
  vi.mocked(ipc.patchLocalSessionState).mockImplementation(async (patch) => {
    persistedLocalState = applyLocalStatePatch(persistedLocalState, patch);
    return persistedLocalState.revision ?? 1;
  });
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  await settle(5000);
  const seen = () => Object.keys(vi.mocked(ipc.saveSessionSeen).mock.lastCall![0] as SeenMarkers).sort();
  const names = () => Object.keys(persistedLocalState.titleRecords ?? {});
  expect(seen()).toEqual(['far:gone', 'near:one']);
  expect(names()).toEqual(['far:gone']);
  expect(localStorage.getItem('iris.sessionDraft:near:gone')).toBeNull();
  expect(localStorage.getItem('iris.sessionDraft:near:one')).not.toBeNull();
  expect(localStorage.getItem('iris.sessionDraft:far:gone')).not.toBeNull();

  const saves = vi.mocked(ipc.saveSessionSeen).mock.calls.length;
  await reply('host-far', offline('far'));
  await settle(5000);
  expect(vi.mocked(ipc.saveSessionSeen).mock.calls.length).toBe(saves);
  expect(localStorage.getItem('iris.sessionDraft:far:gone')).not.toBeNull();

  await changed();
  await reply('host-far', answer('far', []));
  await settle(5000);
  expect(seen()).toEqual(['near:one']);
  expect(names()).toEqual([]);
  expect(localStorage.getItem('iris.sessionDraft:far:gone')).toBeNull();
});

it('keeps the approvals of a silent host while another one answers', async () => {
  await start();
  await reply('host-far', answer('far', [chat('far', 'away')], [listed('far', 'away')]));
  await reply('host-near', answer('near', [chat('near', 'one')], [listed('near', 'one')]));
  expect(waiting()).toContain('2 Approvals Pending');
  await changed();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  expect(waiting()).toContain('1 Approval Pending');
  await reply('host-far', offline('far'));
  expect(waiting()).toBeUndefined();
});

it('reloads the open chat when its own host has something new', async () => {
  await start();
  await reply('host-far', answer('far', [chat('far', 'away')]));
  await reply('host-near', answer('near', [chat('near', 'one')]));
  document.querySelector<HTMLButtonElement>('[data-session-row] button')!.click();
  await settle();
  const reads = () => vi.mocked(ipc.getSessionMessages).mock.calls.length;
  const before = reads();
  const opened = vi.mocked(ipc.getSessionMessages).mock.lastCall![0];
  const other = opened === 'far' ? 'near' : 'far';
  await changed();
  await reply(`host-${other}`, answer(other, [chat(other, 'busy', { messageCount: 9 })]));
  expect(reads()).toBe(before);
  await reply(`host-${opened}`, answer(opened, [chat(opened, opened === 'far' ? 'away' : 'one', { messageCount: 9 })]));
  expect(reads()).toBe(before + 1);
});

it('asks a host again after a request that failed as a whole', async () => {
  vi.mocked(ipc.listAllSessions).mockRejectedValueOnce(new Error('Failed to fetch'));
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  expect(rows()).toEqual(['one']);
  expect(document.body.textContent).toContain('Failed to fetch');
  await changed();
  await reply('host-far', answer('far', [chat('far', 'away')]));
  expect(rows()).toEqual(['away', 'one']);
  expect(document.body.textContent).not.toContain('Failed to fetch');
});

it('takes no answer to a question from before the hosts were changed', async () => {
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  // Queue a follow-up while host-far is still silent, then remove host-far before it answers.
  await changed();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  changeConfig({ ...config, hosts: [HOSTS[1]], agents: [AGENTS[1]] });
  await settle();
  await reply('host-far', answer('far', [chat('far', 'away')]));
  await reply('host-near', answer('near', [chat('near', 'two')]));
  expect(rows()).toEqual(['two']);
  expect(strip()).toEqual([expect.stringContaining('Near')]);
  expect(asked('host-far')).toBe(1);
});

it('ignores out-of-order stale response resolving after a newer refresh following host rename', async () => {
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  // Refresh #1 on host-far is still in flight when host-far is renamed in Settings.
  const staleFar = open.splice(open.findIndex((q) => q.hostId === 'host-far'), 1)[0];
  const renamedHosts = [
    { ...HOSTS[0], name: 'Far Renamed', baseUrl: 'http://far-renamed.example.test:8642' },
    HOSTS[1],
  ];
  changeConfig({ ...config, hosts: renamedHosts });
  await settle();
  // Refresh #2 resolves BEFORE refresh #1 with newer sessions, renamed pill, and newer approvals.
  await reply('host-far', {
    sessions: [chat('far', 'newer')],
    errors: [],
    health: { ...health('host-far', true), name: 'Far Renamed' },
    approvals: [listed('far', 'newer')],
  });
  await reply('host-near', answer('near', [chat('near', 'one')]));
  expect(rows()).toEqual(['newer', 'one']);
  expect(strip()).toEqual([expect.stringContaining('Far Renamed'), expect.stringContaining('Near')]);
  expect(waiting()).toContain('1 Approval Pending');

  // Now stale refresh #1 resolves late with old sessions, old name, offline error, and empty approvals.
  staleFar.reply({
    sessions: [chat('far', 'stale')],
    errors: [{ hostId: 'host-far', agentId: 'far', agentName: 'Far agent', message: 'stale err' }],
    health: health('host-far', false),
    approvals: [],
  });
  await settle();
  expect(rows()).toEqual(['newer', 'one']);
  expect(strip()).toEqual([expect.stringContaining('Far Renamed'), expect.stringContaining('Near')]);
  expect(retry()).toBeNull();
  expect(waiting()).toContain('1 Approval Pending');
});

it('keeps Retry active until its queued follow-up settles when a background ask is already in flight', async () => {
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  await reply('host-far', offline('far'));
  // Background refresh starts ask #2 for host-far (in flight, not waited on).
  await changed();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  // User clicks Retry while ask #2 is still pending.
  retry()!.click();
  await settle(1000);
  await reply('host-near', answer('near', [chat('near', 'one')]));
  expect(retry()!.dataset.retrying).toBe('true');
  // Ask #2 finishes offline; Retry must stay active for the queued ask #3.
  await reply('host-far', offline('far'));
  expect(asked('host-far')).toBe(3);
  expect(retry()!.dataset.retrying).toBe('true');
  // Ask #3 recovers host-far; banner clears and its session appears.
  await reply('host-far', answer('far', [chat('far', 'back')]));
  expect(retry()).toBeNull();
  expect(rows()).toEqual(['back', 'one']);
});

it('reconciles a flapping host cleanly while keeping selected chat and healthy host intact', async () => {
  const marker = { updatedAt: 5, messageCount: 2 };
  vi.mocked(ipc.getSessionSeen).mockResolvedValue({
    'far:kept': marker, 'far:deleted': marker, 'near:one': marker, 'near:two': marker,
  });
  await start();
  await reply('host-far', answer('far', [chat('far', 'kept'), chat('far', 'deleted')], [listed('far', 'kept')]));
  await reply('host-near', answer('near', [chat('near', 'one'), chat('near', 'two')], [listed('near', 'one')]));

  // Select a chat on the healthy host (host-near).
  const nearButton = [...document.querySelectorAll<HTMLButtonElement>('[data-session-row] button')]
    .find((b) => b.textContent!.includes('one chat'))!;
  nearButton.click();
  await settle();
  const historyReadsBefore = vi.mocked(ipc.getSessionMessages).mock.calls.length;

  // Host-far flaps offline: cached far rows stay without duplicates, near selection & approvals stay intact.
  await changed();
  await reply('host-far', offline('far'));
  await reply('host-near', answer('near', [chat('near', 'one'), chat('near', 'two')], [listed('near', 'one')]));
  await settle(5000);
  expect(rows()).toEqual(['deleted', 'kept', 'one', 'two']);
  expect(retry()!.parentElement!.textContent).toContain('1 offline (far agent)');
  expect(waiting()).toContain('1 Approval Pending');
  expect(vi.mocked(ipc.getSessionMessages).mock.calls.length).toBe(historyReadsBefore);
  // Far seen markers were NOT pruned while far was offline.
  expect(vi.mocked(ipc.saveSessionSeen).mock.lastCall?.[0]).toBeUndefined();

  // Host-far recovers with 'deleted' removed and 'fresh' added: deleted row & seen marker clean up, near untouched.
  await changed();
  await reply('host-far', answer('far', [chat('far', 'kept'), chat('far', 'fresh')]));
  await reply('host-near', answer('near', [chat('near', 'one'), chat('near', 'two')], [listed('near', 'one')]));
  await settle(5000);
  expect(rows()).toEqual(['fresh', 'kept', 'one', 'two']);
  expect(retry()).toBeNull();
  expect(waiting()).toContain('1 Approval Pending');
  expect(vi.mocked(ipc.getSessionMessages).mock.calls.length).toBe(historyReadsBefore);
  const seenKeys = Object.keys(vi.mocked(ipc.saveSessionSeen).mock.lastCall![0] as SeenMarkers).sort();
  expect(seenKeys).toEqual(['far:fresh', 'far:kept', 'near:one', 'near:two']);
});

it('clears loading once a post-config refresh finishes even if an older removed host is still hung', async () => {
  await start();
  // Both hosts are still pending; remove host-far before it ever answers.
  changeConfig({ ...config, hosts: [HOSTS[1]], agents: [AGENTS[1]] });
  await settle();
  // The stale gen-0 host-near answer is ignored; the gen-1 host-near answer finishes loading.
  await reply('host-near', answer('near', [chat('near', 'stale')]));
  expect(rows()).toEqual([]);
  await reply('host-near', answer('near', []));
  // Skeleton/loading must be gone even though the removed host-far ask from gen 0 never settled.
  expect(document.querySelector('aside .iris-skeleton')).toBeNull();
  expect(open.filter((q) => q.hostId === 'host-far')).toHaveLength(1);
});

it('keeps failing-agent sessions on a partially failing host and skips metrics fetch for an offline open chat', async () => {
  const twoFarAgents = [
    AGENTS[0],
    { id: 'far-b', hostId: 'host-far', profile: 'worker', name: 'Far B', color: '#f59e0b', defaultProject: null },
    AGENTS[1],
  ];
  config = { ...config, agents: twoFarAgents };
  const sample = (await vi.importActual<typeof ipc>('./lib/ipc').then((m) => m.getAppBootstrap())) as AppBootstrap;
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue({ ...sample, config });

  await start();
  await reply('host-far', {
    sessions: [chat('far', 'alpha'), { ...chat('far', 'beta'), agentId: 'far-b', agentName: 'Far B' }],
    errors: [],
    health: health('host-far', true),
    approvals: [],
  });
  await reply('host-near', answer('near', [chat('near', 'one')]));
  // Open the chat owned by far-b, then let far-b fail while far succeeds.
  const betaBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-session-row] button')]
    .find((b) => b.textContent!.includes('beta chat'))!;
  betaBtn.click();
  await settle();
  const metricsBefore = vi.mocked(ipc.getSessionMetrics).mock.calls.length;

  await changed();
  await reply('host-far', {
    sessions: [chat('far', 'alpha2')],
    errors: [{ hostId: 'host-far', agentId: 'far-b', agentName: 'Far B', message: 'timeout' }],
    health: health('host-far', true),
    approvals: [],
  });
  await reply('host-near', answer('near', [chat('near', 'one')]));
  // far updated to alpha2, far-b kept its cached beta chat, and no doomed metrics fetch ran for far-b.
  expect(rows()).toEqual(['alpha2', 'beta', 'one']);
  expect(retry()!.parentElement!.textContent).toContain('1 offline (Far B)');
  expect(vi.mocked(ipc.getSessionMetrics).mock.calls.length).toBe(metricsBefore);
});

it('keeps unread-approval state for a rejected host when another host answers cleanly', async () => {
  await start();
  await reply('host-far', answer('far', [chat('far', 'away')], [listed('far', 'away')]));
  await reply('host-near', answer('near', [chat('near', 'one')], [listed('near', 'one')]));

  // Trigger refresh where host-far rejects as a whole while host-near answers cleanly.
  await changed();
  open.splice(open.findIndex((q) => q.hostId === 'host-far'), 1)[0].fail(new Error('gateway down'));
  await settle();
  await reply('host-near', answer('near', [chat('near', 'one')], [listed('near', 'one')]));
  // Host-near and host-far's previous approvals remain intact, and the rejection error is shown.
  expect(waiting()).toContain('2 Approvals Pending');
  expect(document.body.textContent).toContain('gateway down');

  // Open the waiting list popover while keeping listPendingApprovals pending so the partial-coverage warning is visible.
  vi.mocked(ipc.listPendingApprovals).mockImplementation(() => new Promise(() => {}));
  [...document.querySelectorAll<HTMLButtonElement>('header button')].find((b) => /Pending/.test(b.textContent!))!.click();
  await settle();
  expect(document.body.textContent).toContain("Couldn't verify approvals on Far");

  // Recovering host-far clears both the error and the partial-coverage warning cleanly.
  await changed();
  await reply('host-far', answer('far', [chat('far', 'away')], [listed('far', 'away')]));
  await reply('host-near', answer('near', [chat('near', 'one')], [listed('near', 'one')]));
  expect(document.body.textContent).not.toContain('gateway down');
  expect(document.body.textContent).not.toContain("Couldn't verify approvals on Far");
});
