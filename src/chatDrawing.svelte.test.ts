// @vitest-environment jsdom
/**
 * A chat whose transcript is hard to draw must not stop the other chats: some models hand out the
 * same tool call id twice in a turn, and a drawing error used to freeze the conversation area.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import * as modelDisplay from './lib/modelDisplay';
import type { RunStreamPayload, SessionSummary, SseFrame } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });
vi.mock('./lib/modelDisplay', { spy: true });

const sessions: SessionSummary[] = ['First', 'Second', 'Third'].map((title) => ({
  id: title.toLowerCase(),
  title,
  hostId: 'local',
  agentId: 'local-root',
  agentName: 'Primary',
  agentColor: '#6366f1',
  projectName: 'Demo',
  cwd: null,
  gitBranch: null,
  model: title === 'Third' ? 'broken-model' : null,
  provider: null,
  preview: '',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  messageCount: 2,
  source: 'api_server',
}));

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;

const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

function makeFrame(seq: number, body: Record<string, unknown>): SseFrame {
  return { id: String(seq), event: null, data: JSON.stringify(body), json: { ...body, seq } };
}

function pushFrame(runId: string, seq: number, body: Record<string, unknown>) {
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId,
    error: null,
    frame: makeFrame(seq, body),
  });
}

async function selectChat(title: string) {
  const rows = [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')];
  rows.find((row) => row.textContent?.trim() === title)!.click();
  await settle();
}

async function startTurnIn(title: string, runId: string) {
  await selectChat(title);
  vi.mocked(sendTurn).mockResolvedValueOnce({
    runId,
    status: 'running',
    inputText: `Prompt for ${title}`,
    images: [],
  });
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = `Prompt for ${title}`;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(async () => {
  vi.useFakeTimers();
  setVisibility('visible');
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Earlier' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => {
    stream = fn;
    return () => {};
  });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.getRun).mockResolvedValue({ status: 'running' });
  vi.mocked(ipc.listAnnouncedTurns).mockResolvedValue([]);
  const bootstrap = await ipc.getAppBootstrap();
  bootstrap.config.ui = { ...bootstrap.config.ui, activityDetail: 'expanded' };
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(bootstrap);
  app = mount(App, { target: document.body });
  await settle();
});

afterEach(async () => {
  await unmount(app);
  setVisibility('visible');
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const plain = (id: string) => [
  { id: 1, role: 'user', content: `Prompt in ${id}` },
  { id: 2, role: 'assistant', content: `Answer in ${id}` },
];
const call = (id: number, callId: string, path: string) => ({
  id, role: 'assistant', content: '', tool_calls: [{ id: callId, function: { name: 'read_file', arguments: `{"path":"${path}"}` } }],
});
const serve = (second: unknown[]) =>
  vi.mocked(ipc.getSessionMessages).mockImplementation(async (_agent, id) => (id === 'second' ? second : plain(id)) as never);
const toolLines = () => transcript().querySelectorAll('[data-activity-item="tool"]').length;

describe('a chat that is hard to draw', () => {
  it('shows a stored turn that uses a tool call id twice, and the chats opened after it', async () => {
    serve([
      { id: 1, role: 'user', content: 'Prompt in second' },
      call(2, 'call_1', 'a.ts'),
      { id: 3, role: 'tool', tool_call_id: 'call_1', content: 'one' },
      call(4, 'call_1', 'b.ts'),
      { id: 5, role: 'tool', tool_call_id: 'call_1', content: 'two' },
      { id: 6, role: 'assistant', content: 'Answer in second' },
    ]);
    await selectChat('Second');
    expect(transcript().textContent).toContain('Answer in second');
    expect(toolLines()).toBe(2);
    await selectChat('First');
    expect(transcript().textContent).toContain('Answer in first');
    expect(transcript().textContent).not.toContain('Answer in second');
  });

  it('keeps showing the right chat when a running turn uses a tool call id twice', async () => {
    serve(plain('second'));
    await startTurnIn('First', 'run-1');
    for (const [seq, preview] of [[1, 'a.ts'], [2, 'b.ts']] as const) {
      pushFrame('run-1', seq, { event: 'tool.started', tool: 'patch', tool_call_id: 'call_1', preview });
      await settle(50);
    }
    expect(toolLines()).toBe(2);
    await selectChat('Second');
    expect(transcript().textContent).toContain('Answer in second');
    await selectChat('First');
    expect(transcript().textContent).toContain('Prompt for First');
    expect(transcript().textContent).not.toContain('Answer in second');
  });

  it('says so in a chat that cannot be drawn, and leaves the others working', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Two turns with one id: nothing a gateway should send, and nothing a keyed list can draw.
    serve([{ id: 1, role: 'user', content: 'One' }, { id: 1, role: 'user', content: 'Two' }]);
    await selectChat('Second');
    expect(document.querySelector('[data-transcript-error]')).not.toBeNull();
    expect(logged).toHaveBeenCalled();
    await selectChat('First');
    expect(document.querySelector('[data-transcript-error]')).toBeNull();
    expect(transcript().textContent).toContain('Answer in first');
  });

  it('leaves the others working when the message box cannot be drawn', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    serve(plain('second'));
    const { modelAccessibleName } = await vi.importActual<typeof modelDisplay>('./lib/modelDisplay');
    vi.mocked(modelDisplay.modelAccessibleName).mockImplementation((id, info) => {
      if (id === 'broken-model') throw new Error('cannot be named');
      return modelAccessibleName(id, info);
    });
    await selectChat('Third');
    expect(document.querySelector('[data-transcript-error]')).not.toBeNull();
    expect(logged).toHaveBeenCalled();
    await selectChat('First');
    expect(document.querySelector('[data-transcript-error]')).toBeNull();
    expect(transcript().textContent).toContain('Answer in first');
  });
});
