// @vitest-environment jsdom
/** A host that is slow or offline holds back nothing of the others, and loses nothing of its own. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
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
let open: Array<{ hostId: string; reply: (answer: AllSessionsResponse) => void }>;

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
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const sample = (await vi.importActual<typeof ipc>('./lib/ipc').then((m) => m.getAppBootstrap())) as AppBootstrap;
  config = { ...sample.config, hosts: HOSTS, agents: AGENTS };
  open = [];
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue({ ...sample, config });
  vi.mocked(ipc.listAllSessions).mockImplementation((_query, hostId) =>
    new Promise((resolve) => open.push({ hostId: hostId!, reply: resolve })));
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
  const name = { phase: 'settled', title: 'Release notes' };
  vi.mocked(ipc.getSessionSeen).mockResolvedValue({ 'far:gone': marker, 'near:gone': marker, 'near:one': marker });
  vi.mocked(ipc.loadLocalSessionState).mockResolvedValue({ titleRecords: { 'far:gone': name, 'near:gone': name } });
  await start();
  await reply('host-near', answer('near', [chat('near', 'one')]));
  await settle(5000);
  const seen = () => Object.keys(vi.mocked(ipc.saveSessionSeen).mock.lastCall![0] as SeenMarkers).sort();
  const names = () => Object.keys((vi.mocked(ipc.saveLocalSessionState).mock.lastCall![0] as LocalSessionState).titleRecords!);
  expect(seen()).toEqual(['far:gone', 'near:one']);
  expect(names()).toEqual(['far:gone']);

  const saves = vi.mocked(ipc.saveSessionSeen).mock.calls.length;
  await reply('host-far', offline('far'));
  await settle(5000);
  expect(vi.mocked(ipc.saveSessionSeen).mock.calls.length).toBe(saves);

  await changed();
  await reply('host-far', answer('far', []));
  await settle(5000);
  expect(seen()).toEqual(['near:one']);
  expect(names()).toEqual([]);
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
