// @vitest-environment jsdom
/**
 * The whole app while a reply streams: every backend call is counted, whoever makes it. An effect
 * that watches a session or run object asks again for each piece, and fails here.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as attachmentsIpc from './lib/attachmentsIpc';
import * as delegationIpc from './lib/delegationIpc';
import * as ipc from './lib/ipc';
import type { RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });
vi.mock('./lib/delegationIpc', { spy: true });

const PIECES = 40;

const session: SessionSummary = {
  id: 'first', title: 'First', hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: '/workspace/demo-app', gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
};

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let seq = 0;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

function send(event: string, fields: Record<string, unknown>) {
  seq += 1;
  const json = { event, seq, ...fields };
  stream({ kind: 'frame', agentId: 'local-root', runId: 'reply', error: null,
    frame: { id: String(seq), event: null, data: JSON.stringify(json), json } });
}

/** Calls made so far, by command. */
function calls(): Record<string, number> {
  const all: Record<string, number> = {};
  for (const module of [ipc, attachmentsIpc, delegationIpc]) {
    for (const [name, fn] of Object.entries(module)) {
      if (vi.isMockFunction(fn)) all[name] = (all[name] ?? 0) + fn.mock.calls.length;
    }
  }
  return all;
}

beforeEach(async () => {
  vi.useFakeTimers();
  seq = 0;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const data = await (await vi.importActual<typeof ipc>('./lib/ipc')).getAppBootstrap();
  Object.assign(data.config.ui, { statusBarVisible: true, statusBarAccountUsage: true });
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(data);
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [session], errors: [] });
  vi.mocked(ipc.getSession).mockResolvedValue(session);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Hello' }]);
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(attachmentsIpc.sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Go on', images: [] });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('calls the backend for the turn, not for each streamed piece', async () => {
  app = mount(App, { target: document.body });
  await settle();
  const rows = Array.from(document.querySelectorAll<HTMLElement>('aside button span.truncate.block'));
  rows.find((row) => row.textContent?.trim() === 'First')!.click();
  await settle();
  const input = document.querySelector('textarea')!;
  input.value = 'Go on';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  send('message.delta', { delta: 'The ' });
  await settle(25);

  const before = calls();
  for (let i = 0; i < PIECES; i += 1) {
    send('message.delta', { delta: 'word ' });
    await settle(25);
  }
  expect(document.querySelector('[data-block="reply"]')?.textContent).toContain('word word');
  const during = calls();
  const repeated = Object.fromEntries(
    Object.entries(during).map(([name, n]) => [name, n - before[name]]).filter(([, n]) => Number(n) >= PIECES / 10),
  );
  expect(repeated).toEqual({});

  // The end of the turn reads again what the turn can have changed.
  send('run.completed', { output: 'Done', usage: { input_tokens: 10, output_tokens: PIECES } });
  await settle(25);
  let after = calls();
  // Turn completion refreshes the jobs; capabilities/routing stay cached per agent.
  expect(after.listAgentJobs).toBeGreaterThan(during.listAgentJobs);
  // Account usage follows too, at most once a minute.
  await settle(60_000);
  after = calls();
  expect(after.getAccountUsage).toBeGreaterThan(during.getAccountUsage);
});
