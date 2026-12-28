// @vitest-environment jsdom
/** A message written while an approval waits: in which order it and the refusal reach the gateway. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import type { RunStreamPayload, SessionSummary } from './lib/types';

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
let seq = 0;
let calls: string[];
const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const card = () => q('[data-approval-state="active"]');
const box = () => q<HTMLTextAreaElement>('textarea')!;
const denySend = () => q<HTMLButtonElement>('[data-deny-send-button]');
const later = () => q<HTMLButtonElement>('[data-steer-button]')!;
const label = () => q('[data-steer-label]')?.textContent?.trim();
const note = () => q('[data-approval-note]')?.textContent?.trim();

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}
async function emit(body: Record<string, unknown>) {
  seq += 1;
  const json = { ...body, seq };
  stream({ kind: 'frame', agentId: 'local-root', runId: 'reply', error: null,
    frame: { id: String(seq), event: null, data: JSON.stringify(json), json } });
  await settle();
}
const ask = async (id: string, extra: Record<string, unknown> = {}) => {
  await emit({ event: 'tool.started', tool: 'terminal', tool_call_id: `call-${id}`, preview: 'rm -rf build' });
  await emit({ event: 'approval.request', request_id: id, command: `rm -rf ${id}`, choices: ['once', 'deny'],
    execution_generation: 1, tool_call_id: `call-${id}`, ...extra });
};
function type(text: string) {
  box().value = text;
  box().dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}
async function enter(extra: KeyboardEventInit = {}) {
  box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...extra }));
  await settle();
}

beforeEach(async () => {
  seq = 0;
  calls = [];
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({
    sessions: [session], errors: [], health: (await ipc.getHostsHealth())[0], approvals: [],
  }));
  vi.mocked(ipc.getSession).mockResolvedValue(session);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.stopRun).mockResolvedValue({} as never);
  vi.mocked(ipc.steerRun).mockImplementation(async (_a, _r, body) => void calls.push(`steer ${(body as { input: string }).input}`));
  vi.mocked(ipc.approveRun).mockImplementation(async (_a, _r, body) => {
    const answer = body as { request_id: string; choice: string };
    calls.push(`${answer.choice} ${answer.request_id}`);
    return {};
  });
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
  app = mount(App, { target: document.body });
  await settle();
  [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
    .find((row) => row.textContent?.trim() === 'First')!.click();
  await settle();
  type('Continue');
  await enter();
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('sends the message, then denies that request, and shows the text once as sent', async () => {
  await ask('req-1');
  expect(box().placeholder).toContain('waiting for your approval');
  await settle(1000);
  type('Why this folder?');
  denySend()!.click();
  await settle();
  expect(calls).toEqual(['steer Why this folder?', 'deny req-1']);
  expect(card()).toBeNull();
  expect(box().value).toBe('');
  expect(document.querySelectorAll('[data-steer-label]')).toHaveLength(1);
  expect(q('[data-block="user"]:has([data-steer-label]) [data-sent-text]')!.textContent).toBe('Why this folder?');
  await emit({ event: 'tool.failed', tool: 'terminal', tool_call_id: 'call-req-1', error: true });
  expect(label()).toBe('Steer');
});

it('keeps the text and denies nothing when the message is refused', async () => {
  vi.mocked(ipc.steerRun).mockRejectedValue(new Error('steer rejected'));
  await ask('req-1');
  await settle(1000);
  type('Why?');
  denySend()!.click();
  await settle();
  expect(calls).toEqual([]);
  expect(card()).not.toBeNull();
  expect(box().value).toBe('Why?');
  expect(document.body.textContent).toContain('so the request was not denied. steer rejected');
});

it('says so when the refusal fails, and does not keep the text to be sent again', async () => {
  vi.mocked(ipc.approveRun).mockRejectedValue(new Error('HTTP 502'));
  await ask('req-1');
  await settle(1000);
  type('Why?');
  denySend()!.click();
  await settle();
  expect(calls).toEqual(['steer Why?']);
  expect(box().value).toBe('');
  expect(card()).not.toBeNull();
  expect(label()).toBe('Steer · waiting for your approval');
  expect(document.body.textContent).toContain('Your message was sent, but the request was not denied');
});

it('does not deny the next request when the one on the card is settled meanwhile', async () => {
  let accept!: (value: unknown) => void;
  vi.mocked(ipc.steerRun).mockReturnValue(new Promise((resolve) => (accept = resolve)));
  await ask('req-1');
  await ask('req-2');
  await settle(1000);
  type('Why?');
  denySend()!.click();
  await settle();
  // No other answer goes out while the message is on its way.
  expect([...card()!.querySelectorAll('button')].filter((b) => /Deny|Sending/.test(b.textContent ?? '')).every((b) => b.disabled)).toBe(true);
  await emit({ event: 'approval.settled', request_id: 'req-1' });
  accept({});
  await settle();
  expect(calls).toEqual([]);
  expect(card()!.textContent).toContain('rm -rf req-2');
});

it('says that a request had run out, and leaves the message sent', async () => {
  vi.mocked(ipc.approveRun).mockRejectedValue(new Error('HTTP 409: approval_not_pending'));
  await ask('req-1');
  await settle(1000);
  type('Why?');
  denySend()!.click();
  await settle();
  expect(calls).toEqual(['steer Why?']);
  expect(note()).toContain('had already stopped waiting, so it was not denied');
  expect(box().value).toBe('');
});

it('denies only the open request of several and says that others wait', async () => {
  await ask('req-1');
  await ask('req-2');
  await ask('req-3');
  await settle(1000);
  type('Not these');
  denySend()!.click();
  await settle();
  expect(calls).toEqual(['steer Not these', 'deny req-1']);
  expect(card()!.textContent).toContain('rm -rf req-2');
  expect(note()).toContain('answered the 2 other requests');
  expect(label()).toBe('Steer · waiting for your approval');
});

it('labels a message that waits for the answer until the agent can read it', async () => {
  await ask('req-1');
  await settle(1000);
  type('Then run the tests');
  expect(later().textContent?.trim()).toBe('Send after I answer');
  later().click();
  await settle();
  expect(calls).toEqual(['steer Then run the tests']);
  expect(label()).toBe('Steer · waiting for your approval');
  // The gateway may confirm the steer: the approval still waits.
  await emit({ event: 'run.steered', accepted: true });
  expect(document.body.textContent).toContain('Needs Approval');
  expect(label()).toBe('Steer · waiting for your approval');
  await emit({ event: 'approval.responded', request_id: 'req-1', choice: 'once' });
  expect(label()).toBe('Steer · waiting for this step');
  await emit({ event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-req-1' });
  expect(label()).toBe('Steer');
  // A later request does not make a message that was read wait again.
  await ask('req-2');
  expect(label()).toBe('Steer');
});

it('Enter takes the main action for a message begun with the request in view', async () => {
  await ask('req-1');
  await settle(1000);
  type('Why?');
  await enter({ repeat: true });
  expect(calls).toEqual([]);
  await enter();
  expect(calls).toEqual(['steer Why?', 'deny req-1']);
});

it('Enter neither sends nor denies for a message begun before the request', async () => {
  type('Also update the not');
  await ask('req-1');
  await enter();
  type('Also update the notes');
  await settle(5000);
  await enter();
  expect(calls).toEqual([]);
  expect(box().value).toBe('Also update the notes');
  expect(note()).toContain('choose Deny & send or Send after I answer');
  // The button, which says what it does, still works.
  denySend()!.click();
  await settle();
  expect(calls).toEqual(['steer Also update the notes', 'deny req-1']);
});

it('ignores a click meant for the button that stood there before the request', async () => {
  type('Go on');
  await ask('req-1');
  denySend()!.click();
  await settle();
  expect(calls).toEqual([]);
});

it('Stop, Send when done and Iris commands work as before while a request waits', async () => {
  await ask('req-1');
  await settle(1000);
  type('Then write it down');
  q('[data-hold-button]')!.click();
  await settle();
  expect(calls).toEqual([]);
  expect(document.body.textContent).toContain('Then write it down');
  type('/stop');
  await enter();
  expect(ipc.stopRun).toHaveBeenCalledTimes(1);
  expect(calls).toEqual([]);
});

it('is not offered when the gateway could deny another request', async () => {
  await ask('req-1', { request_id: undefined });
  await ask('req-2');
  type('Why?');
  expect(card()).not.toBeNull();
  expect(denySend()).toBeNull();
  expect(later().textContent?.trim()).toBe('Send after I answer');
});
