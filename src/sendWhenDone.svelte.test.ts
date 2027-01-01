// @vitest-environment jsdom
/** "Send when done" in the whole app: held while the agent works, sent once, or asked about. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as attachments from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import type { RunStreamPayload, SessionSummary, SessionTurnEvent } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const sessions = ['One', 'Two'].map((title, i): SessionSummary => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 9 - i, messageCount: 2, source: 'api_server',
}));

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let startTurn: (event: SessionTurnEvent) => void;
let seq = 0;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}
async function begin(sessionId = 'one', runId = `run-${sessionId}`) {
  startTurn({ agentId: 'local-root', sessionId, runId, origin: 'automation',
    displayKind: null, displayText: null, text: null, inProgress: false });
  await settle();
}
async function emit(body: Record<string, unknown>, runId = 'run-one') {
  seq += 1;
  const json = { ...body, seq };
  stream({ kind: 'frame', agentId: 'local-root', runId, error: null,
    frame: { id: String(seq), event: null, data: JSON.stringify(json), json } });
  await settle();
}
async function select(title: string) {
  [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
    .find((row) => row.textContent?.trim() === title)!.click();
  await settle();
}
const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const box = () => q<HTMLTextAreaElement>('textarea')!;
const held = () => q('[data-held-message]');
const status = () => q('[data-held-status]')?.textContent?.trim();
const sent = () => vi.mocked(attachments.sendTurn).mock.calls.map(([, request]) => request.text);
async function type(text: string) {
  box().value = text;
  box().dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}
async function click(selector: string) {
  q(selector)!.click();
  await settle();
}
async function hold(text: string) {
  await type(text);
  await click('[data-hold-button]');
}
async function open() {
  app = mount(App, { target: document.body });
  await settle();
  await select('One');
}
async function close() {
  await unmount(app);
  document.body.innerHTML = '';
}

beforeEach(async () => {
  seq = 0;
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_agent, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.listenSessionTurns).mockImplementation(async (fn) => { startTurn = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.stopRun).mockResolvedValue(undefined as never);
  let runs = 0;
  vi.mocked(attachments.sendTurn).mockImplementation(async (_agent, request) => {
    runs += 1;
    return { runId: `sent-${runs}`, status: 'started', inputText: request.text, images: [] } as never;
  });
  await open();
});

afterEach(async () => {
  await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('holds the message while the agent works and sends it once when it has finished', async () => {
  expect(q('[data-hold-button]')).toBeNull();
  await begin();
  await hold('Now write the release note.');
  expect(status()).toBe('Sends when Primary finishes');
  expect(box().value).toBe('');
  expect(sent()).toEqual([]);
  await type('A later thought');
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);
  expect(sent()).toEqual(['Now write the release note.']);
  expect(held()).toBeNull();
  // What was being typed is untouched, and the new turn is the one on screen.
  expect(box().value).toBe('A later thought');
  expect(q('[data-steer-button]')).not.toBeNull();
  await emit({ event: 'run.completed', output: 'Written.' }, 'sent-1');
  await settle(5000);
  expect(sent()).toHaveLength(1);
});

it('sends it also when another chat is open', async () => {
  await begin();
  await hold('Next step.');
  await select('Two');
  expect(held()).toBeNull();
  await emit({ event: 'run.completed', output: 'Done.' });
  expect(vi.mocked(attachments.sendTurn).mock.calls.map(([, r]) => [r.body, r.text])).toEqual([[{ session_id: 'one' }, 'Next step.']]);
});

it.each([
  ['fails', { event: 'run.failed', error: 'No credits left.' }, /^The work failed\./],
  ['is stopped', { event: 'run.cancelled' }, /^The work was stopped\./],
  ['is interrupted', { event: 'run.interrupted' }, /^The work was interrupted\./],
  ['misses a steer', { event: 'run.completed', output: 'Done.', pending_steer: 'Use b.ts' }, /^Your steer did not reach/],
])('asks before sending when the work %s', async (_how, event, reason) => {
  await begin();
  await hold('Next step.');
  await emit(event);
  await settle(5000);
  expect(sent()).toEqual([]);
  expect(status()).toMatch(reason);
  expect(status()).toMatch(/Send it anyway\?$/);
  // The transcript was read long ago, so there is nothing left to wait for: no clock moves here.
  await click('[data-held-send]');
  expect(sent()).toEqual(['Next step.']);
  expect(held()).toBeNull();
});

it('asks when the turn finished before the stop reached it', async () => {
  await begin();
  await hold('Next step.');
  await click('button[title^="Stop active run"]');
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);
  expect(sent()).toEqual([]);
  expect(status()).toMatch(/^The work was stopped/);
});

it('lets a message it asked about wait for a turn that runs again', async () => {
  await begin();
  await hold('Next step.');
  await emit({ event: 'run.failed', error: 'No.' });
  await begin('one', 'run-again');
  expect(q('[data-held-send]')!.textContent!.trim()).toBe('Send when done');
  await click('[data-held-send]');
  expect(sent()).toEqual([]);
  await emit({ event: 'run.completed', output: 'Done.' }, 'run-again');
  await settle(5000);
  expect(sent()).toEqual(['Next step.']);
});

it('puts the message back in the box on Edit, before what was typed since, and drops it on Remove', async () => {
  await begin();
  await hold('First.');
  await hold('Second.');
  expect(q('[data-held-text]')!.textContent).toBe('First.\n\nSecond.');
  await type('Third.');
  await click('[data-held-edit]');
  expect(held()).toBeNull();
  expect(box().value).toBe('First.\n\nSecond.\n\nThird.');
  await click('[data-hold-button]');
  await click('[data-held-remove]');
  expect(held()).toBeNull();
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);
  expect(sent()).toEqual([]);
});

it('steers the turn at once while a message waits, and sends that message afterwards', async () => {
  vi.mocked(ipc.steerRun).mockResolvedValue(undefined as never);
  await begin();
  await hold('Next step.');
  await type('Use the short form.');
  await click('[data-steer-button]');
  expect(vi.mocked(ipc.steerRun).mock.calls.map(([, run, body]) => [run, body])).toEqual([['run-one', { input: 'Use the short form.' }]]);
  expect(status()).toBe('Sends when Primary finishes');
  expect(sent()).toEqual([]);
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);
  expect(sent()).toEqual(['Next step.']);
});

it('sends the attachments of the message that waited', async () => {
  await begin();
  await type('Read this.');
  await click('[data-attach-trigger]');
  await click('[data-attach-action="url"]');
  const address = q<HTMLInputElement>('[data-attach-url-dialog] input')!;
  address.value = 'https://example.com/guide';
  address.dispatchEvent(new Event('input', { bubbles: true }));
  await click('[data-attach-url-submit]');
  await click('[data-hold-button]');
  expect(q('[data-held-attachments]')!.textContent!.trim()).toBe('+ 1 attachment');
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);
  expect(vi.mocked(attachments.sendTurn).mock.calls.map(([, r]) => [r.text, r.items])).toEqual([
    ['Read this.', [{ type: 'url', url: 'https://example.com/guide' }]],
  ]);
});

it('keeps the message and says why when the gateway refuses it', async () => {
  vi.mocked(attachments.sendTurn).mockRejectedValueOnce(new Error('HTTP 503'));
  await begin();
  await hold('Next step.');
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);
  expect(status()).toBe('It was not sent: HTTP 503. Send it anyway?');
  expect(q('[data-held-text]')!.textContent).toBe('Next step.');
});

it('does not copy a failed Send when done release into the chat draft when another chat is open', async () => {
  vi.mocked(attachments.sendTurn).mockRejectedValueOnce(new Error('Gateway offline'));
  await begin();
  await hold('Queued only once.');
  // Switch to another chat before chat One's running turn completes and triggers release.
  await select('Two');
  await emit({ event: 'run.completed', output: 'Done.' });
  await settle(5000);

  // Return to chat One: the held card asks what to do, and the composer draft stays empty.
  await select('One');
  expect(status()).toBe('It was not sent: Gateway offline. Send it anyway?');
  expect(q('[data-held-text]')!.textContent).toBe('Queued only once.');
  expect(box().value).toBe('');
  expect(localStorage.getItem('iris.sessionDraft:local-root:one')).toBeNull();

  // Editing the held card moves the text into the composer once without duplicating it.
  await click('[data-held-edit]');
  expect(held()).toBeNull();
  expect(box().value).toBe('Queued only once.');
});

it('asks about the message after a restart, and never sends it by itself', async () => {
  await begin();
  await hold('Next step.');
  await close();
  await open();
  expect(status()).toBe('Iris was closed while this waited. Send it anyway?');
  await settle(5000);
  expect(sent()).toEqual([]);
  await click('[data-held-remove]');
  await close();
  await open();
  expect(held()).toBeNull();
});
