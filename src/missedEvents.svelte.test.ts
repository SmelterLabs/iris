// @vitest-environment jsdom
/** A page that missed events shows what it missed, never a reply with a hole in it. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import { onEventsMissed } from './lib/transport';
import type { SseFrame, RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const session: SessionSummary = {
  id: 'first', title: 'First', hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
};

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let missed: () => void;
const shown = () => document.body.textContent!;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

const frame = (seq: number, body: Record<string, unknown>): SseFrame =>
  ({ id: String(seq), event: null, data: '', json: { ...body, seq } });
const text = (seq: number, delta: string) => frame(seq, { event: 'message.delta', delta });

async function emit(next: SseFrame) {
  stream({ kind: 'frame', agentId: 'local-root', runId: 'reply', error: null, frame: next });
  // Streamed deltas commit once per animation frame (~16 ms); advance one frame.
  await settle(20);
}

async function open() {
  app = mount(App, { target: document.body });
  await settle();
  const rows = [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')];
  rows.find((row) => row.textContent?.trim() === 'First')!.click();
  await settle();
}

async function startTurn() {
  await open();
  const input = document.querySelector('textarea')!;
  input.value = 'Continue';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  await emit(text(1, 'alpha '));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [session], errors: [] });
  vi.mocked(ipc.getSession).mockResolvedValue(session);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Earlier' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.getRun).mockResolvedValue({ status: 'running' });
  vi.mocked(ipc.listAnnouncedTurns).mockResolvedValue([]);
  const listeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => { listeners.add(fn); return () => listeners.delete(fn); });
  missed = () => listeners.forEach((fn) => fn());
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('fills the gap in a reply before it shows what came after it', async () => {
  await startTurn();
  let answer!: (events: ipc.MissedRunEvents) => void;
  vi.mocked(ipc.missedRunEvents).mockReturnValue(new Promise((resolve) => (answer = resolve)));
  missed();
  await emit(text(4, 'delta '));
  expect(shown()).toContain('alpha');
  expect(shown()).not.toContain('delta');
  expect(ipc.missedRunEvents).toHaveBeenCalledWith('local-root', 'reply', '1');

  // The answer reaches past the gap; what the page has already is not shown twice.
  answer({ frames: [text(2, 'beta '), text(3, 'gamma '), text(4, 'delta ')], complete: true, followed: true });
  await settle();
  await emit(text(5, 'omega'));
  expect(shown()).toContain('alpha beta gamma delta omega');
  expect(ipc.subscribeRunEvents).toHaveBeenCalledTimes(1);
});

it('asks once more when it falls behind while catching up', async () => {
  await startTurn();
  const answers: Array<(events: ipc.MissedRunEvents) => void> = [];
  vi.mocked(ipc.missedRunEvents).mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  missed();
  await emit(text(3, 'gamma '));
  missed();
  await emit(text(6, 'zeta'));
  answers[0]({ frames: [text(2, 'beta '), text(3, 'gamma ')], complete: true, followed: true });
  await settle();
  expect(shown()).not.toContain('zeta');
  expect(ipc.missedRunEvents).toHaveBeenLastCalledWith('local-root', 'reply', '3');
  answers[1]({ frames: [text(4, 'delta '), text(5, 'epsilon ')], complete: true, followed: true });
  await settle();
  expect(shown()).toContain('alpha beta gamma delta epsilon zeta');
});

it('says where a part is missing that the gateway no longer has, until the reply is finished', async () => {
  await startTurn();
  vi.mocked(ipc.missedRunEvents).mockResolvedValue({ frames: [], complete: false, followed: true });
  missed();
  await settle();
  missed();
  await settle();
  await emit(text(9, 'omega '));
  expect(shown()).toMatch(/alpha\s.*did not reach this device.*omega/s);
  expect(shown().match(/did not reach this device/g)).toHaveLength(1);

  vi.mocked(ipc.getSessionMessages).mockResolvedValue([
    { id: 2, role: 'user', content: 'Continue' },
    { id: 3, role: 'assistant', content: 'alpha beta omega' },
  ]);
  await emit(frame(10, { event: 'run.completed', output: 'alpha beta omega' }));
  await settle(100);
  expect(shown()).toContain('alpha beta omega');
  expect(shown()).not.toContain('did not reach this device');
});

it('keeps trying, and follows a run again that the server lost', async () => {
  await startTurn();
  vi.mocked(ipc.missedRunEvents)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ frames: [], complete: true, followed: false });
  missed();
  await settle(1500);
  expect(ipc.missedRunEvents).toHaveBeenCalledTimes(2);
  expect(ipc.subscribeRunEvents).toHaveBeenLastCalledWith('local-root', 'reply', '1');
  await emit(text(2, 'beta'));
  expect(shown()).toContain('alpha beta');
});

it('ends a run that ended in the gap', async () => {
  await startTurn();
  vi.mocked(ipc.getRun).mockResolvedValue({ status: 'completed', output: 'alpha beta' });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([
    { id: 2, role: 'user', content: 'Continue' },
    { id: 3, role: 'assistant', content: 'alpha beta' },
  ]);
  missed();
  await settle(100);
  expect(shown()).toContain('alpha beta');
  expect(ipc.missedRunEvents).not.toHaveBeenCalled();
});

it('shows a turn whose announcement was missed, with the question it asked', async () => {
  await open();
  vi.mocked(ipc.listAnnouncedTurns).mockResolvedValue([{
    agentId: 'local-root', sessionId: 'first', runId: 'reply', origin: 'external',
    displayKind: null, displayText: null, text: 'Elsewhere', inProgress: true,
  }]);
  vi.mocked(ipc.missedRunEvents).mockResolvedValue({
    frames: [frame(3, { event: 'approval.request', request_id: 'req-1', command: 'ls build', choices: ['once', 'deny'] })],
    complete: true, followed: true,
  });
  missed();
  await settle();
  expect(document.querySelector('[data-approval-state="active"]')!.textContent).toContain('ls build');
});

it('takes over hosts, agents and projects that changed in the gap', async () => {
  await open();
  const data = await ipc.getAppBootstrap();
  const config = { ...data.config, agents: data.config.agents.map((a) => ({ ...a, name: 'Renamed elsewhere' })) };
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue({ ...data, config } as typeof data);
  missed();
  await settle();
  expect(document.body.innerHTML).toContain('Renamed elsewhere');
});
