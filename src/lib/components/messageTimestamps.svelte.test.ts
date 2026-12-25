// @vitest-environment jsdom
/**
 * Message timestamps in the mounted chat: which bubbles get one, what the element says and
 * what the setting does. jsdom does no layout, so the position itself is checked in the
 * running app; the stylesheet rules behind it are covered in `messageTime.test.ts`.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatFullMessageTime, formatMessageTime } from '../messageTime';
import { applyRunStreamPayload, createInitialRunState } from '../runs';
import type { ActiveRunState, PersistedMessage, RunStreamPayload, SessionSummary } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';

const rust = vi.hoisted(() => ({
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  listenUploadProgress: vi.fn(),
}));
vi.mock('../attachmentsIpc', async (importOriginal) => ({ ...(await importOriginal<object>()), ...rust }));
const ipc = vi.hoisted(() => ({ getSessionMessages: vi.fn(), listBackgroundTasks: vi.fn() }));
vi.mock('../ipc', () => ipc);

const SESSION: SessionSummary = {
  id: 'session-1',
  title: 'Demo session',
  preview: '',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  agentColor: '#6366f1',
  projectName: 'demo-app',
  projectInferred: false,
  cwd: '/workspace/demo-app',
  gitBranch: null,
  model: 'alpha-text',
  provider: 'provider-alpha',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  messageCount: 4,
  source: 'api_server',
};

// Noon, so the day before and the day after are the same in every time zone's morning and evening.
const NOW = new Date(2026, 5, 10, 12, 0, 0).getTime();
const sec = (ms: number) => ms / 1000;
const SENT = NOW - 3 * 3_600_000;
const ANSWERED = SENT + 42_000;
const YESTERDAY = NOW - 26 * 3_600_000;

const MESSAGES: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'What changed yesterday?', timestamp: sec(YESTERDAY) },
  {
    id: 2,
    role: 'assistant',
    content: 'Let me look.',
    tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'terminal', arguments: '{"command":"git log"}' } }],
    timestamp: sec(YESTERDAY + 5_000),
  },
  { id: 3, role: 'tool', tool_call_id: 'call-1', tool_name: 'terminal', content: '{"output":"ok"}', timestamp: sec(YESTERDAY + 9_000) },
  { id: 4, role: 'assistant', content: 'Two files changed.', timestamp: sec(YESTERDAY + 20_000) },
  { id: 5, role: 'user', content: 'And today?', timestamp: sec(SENT) },
  { id: 6, role: 'assistant', content: 'Nothing yet.', timestamp: sec(ANSWERED) },
  // A message the gateway returned without a time.
  { id: 7, role: 'user', content: 'Thanks' },
  { id: 8, role: 'assistant', content: 'Any time.', timestamp: null },
];

let target: HTMLDivElement;
let mounted: Array<Record<string, unknown>> = [];

function frame(runId: string, seq: number, body: Record<string, unknown>): RunStreamPayload {
  return {
    agentId: 'agent-alpha',
    runId,
    kind: 'frame',
    frame: { event: null, id: String(seq), data: JSON.stringify(body), json: { ...body, seq } },
    error: null,
  };
}

function render(over: Record<string, unknown> = {}) {
  const noop = vi.fn();
  const props = $state({
    session: SESSION,
    hostName: 'Local Host',
    activeRun: null as ActiveRunState | null,
    historyVersion: 0,
    showTimestamps: true,
    showUsage: true,
    draft: '',
    attachments: [],
    skills: [],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    favoriteModels: [],
    hosts: [],
    agents: [],
    projects: [],
    onSelectAgent: noop,
    onSelectFolder: noop,
    onDraftChange: noop,
    onAttachmentsPatch: noop,
    onSend: noop,
    onSteer: noop,
    onStop: noop,
    onApprove: noop,
    onDismissRun: noop,
    onSelectModel: noop,
    onRefreshModels: noop,
    onToggleFavoriteModel: noop,
    onNewSession: noop,
    onForkSession: noop,
    onRenameSession: noop,
    ...over,
  });
  mounted.push(mount(ChatWorkspace as never, { target, props: props as never }) as Record<string, unknown>);
  flushSync();
  return props;
}

/** Let the mocked history load and the transcript render. Only promises are awaited. */
async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

const stamps = () => Array.from(target.querySelectorAll<HTMLTimeElement>('time[data-message-time]'));
const bubbles = () => Array.from(target.querySelectorAll<HTMLElement>('[data-block="user"], [data-block="reply"]'));
const stampOf = (bubble: HTMLElement) => bubble.querySelector<HTMLTimeElement>('time[data-message-time]');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
  target = document.createElement('div');
  document.body.appendChild(target);
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of [...Object.values(rust), ...Object.values(ipc)]) fn.mockReset();
  rust.getHostCapabilities.mockResolvedValue(null);
  rust.getModelVision.mockResolvedValue(null);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.listenUploadProgress.mockResolvedValue(() => {});
  ipc.getSessionMessages.mockResolvedValue({ data: MESSAGES });
  ipc.listBackgroundTasks.mockResolvedValue({ supported: true, tasks: [], sources: [], truncated: false });
});

afterEach(() => {
  for (const instance of mounted) unmount(instance);
  mounted = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('message footer: copy button and usage pill', () => {
  const copyButtons = () => [...target.querySelectorAll<HTMLButtonElement>('button[data-message-copy]')];
  const usagePills = () => [...target.querySelectorAll<HTMLButtonElement>('button[data-message-usage]')];

  it('replaces the inline Fork button with a Copy button that copies text and shows brief Copied feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const props = render();
    await settle();

    // No inline Fork button remains beside bubbles.
    expect(target.querySelectorAll('button[title="Fork from here"]')).toHaveLength(0);
    // Every bubble with text gets a Copy button, even when timestamps are hidden.
    expect(copyButtons()).toHaveLength(7);
    props.showTimestamps = false;
    flushSync();
    expect(stamps()).toHaveLength(0);
    expect(copyButtons()).toHaveLength(7);

    const firstCopy = copyButtons()[0];
    expect(firstCopy.getAttribute('aria-label')).toBe('Copy message');
    expect(firstCopy.querySelector('svg')).not.toBeNull();

    firstCopy.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith('What changed yesterday?');
    expect(firstCopy.dataset.copied).toBe('true');
    expect(firstCopy.getAttribute('aria-label')).toBe('Copied');
    expect(firstCopy.textContent).toContain('Copied');

    vi.advanceTimersByTime(1700);
    flushSync();
    expect(firstCopy.dataset.copied).toBeUndefined();
    expect(firstCopy.getAttribute('aria-label')).toBe('Copy message');
  });

  it('shows the optional Usage pill backed by per-turn tokens, respects showUsage, and invokes onOpenUsage', async () => {
    const onOpenUsage = vi.fn();
    ipc.getSessionMessages.mockResolvedValue({
      data: [
        { id: 1, role: 'user', content: 'Summarize usage', timestamp: sec(SENT) },
        { id: 2, role: 'assistant', content: 'Done.', token_count: 77_400, timestamp: sec(ANSWERED) },
      ],
    });
    const props = render({ showUsage: true, onOpenUsage });
    await settle();

    expect(usagePills()).toHaveLength(1);
    const pill = usagePills()[0];
    expect(pill.textContent?.trim()).toBe('Usage 77.4k tok');
    expect(pill.querySelector('svg')).not.toBeNull();

    pill.click();
    expect(onOpenUsage).toHaveBeenCalledTimes(1);

    props.showUsage = false;
    flushSync();
    expect(usagePills()).toHaveLength(0);

    props.showUsage = true;
    flushSync();
    expect(usagePills()).toHaveLength(1);
  });

  it('falls back to lastUsage on the latest reply when the stored message has no token_count', async () => {
    const onOpenUsage = vi.fn();
    ipc.getSessionMessages.mockResolvedValue({
      data: [
        { id: 1, role: 'user', content: 'Hello', timestamp: sec(SENT) },
        { id: 2, role: 'assistant', content: 'Hi there!', timestamp: sec(ANSWERED) },
      ],
    });
    render({
      showUsage: true,
      lastUsage: { input_tokens: 12_000, output_tokens: 450 },
      onOpenUsage,
    });
    await settle();

    expect(usagePills()).toHaveLength(1);
    expect(usagePills()[0].textContent?.trim()).toBe('Usage 12.4k tok');
  });
});

describe('who wrote it', () => {
  const metaOf = (bubble: HTMLElement) => bubble.querySelector<HTMLElement>('[data-message-meta]');

  it('starts every reply with the name, the time and Copy, in that order', async () => {
    render();
    await settle();
    const replies = bubbles().filter((bubble) => bubble.dataset.block === 'reply');
    expect(replies).toHaveLength(4);
    for (const reply of replies) {
      const meta = metaOf(reply)!;
      expect(reply.firstElementChild).toBe(meta);
      expect(meta.querySelector('[data-message-name]')!.textContent).toBe('Alpha');
      expect(meta.lastElementChild!.matches('[data-message-copy="assistant"]')).toBe(true);
      // An icon only; the word belongs to your own messages.
      expect(meta.lastElementChild!.textContent!.trim()).toBe('');
    }
    expect([...metaOf(replies[0])!.children].map((el) => el.tagName)).toEqual(['SPAN', 'TIME', 'BUTTON']);
  });

  it('shows no YOU label on your message, and puts the time and Copy after its text', async () => {
    render();
    await settle();
    const mine = bubbles()[0];
    const label = [...mine.querySelectorAll('span')].find((el) => el.textContent === 'You')!;
    // Still said to a screen reader, never drawn.
    expect(label.classList.contains('sr-only')).toBe(true);
    expect(mine.querySelector('[data-steer-label]')).toBeNull();
    const meta = metaOf(mine)!;
    expect(mine.lastElementChild).toBe(meta);
    expect(meta.querySelector('[data-message-name]')).toBeNull();
    expect(meta.querySelector('button')!.textContent!.trim()).toBe('Copy');
    expect(mine.classList.contains('iris-bubble-meta')).toBe(true);
  });

  it('has no command hint beside the model button', async () => {
    render();
    await settle();
    expect(target.querySelector('[data-composer-bar]')!.textContent).not.toContain('/skills');
  });
});

describe('timestamps of stored messages', () => {
  it('puts one on every bubble that has a time, on the side of the bubble', async () => {
    render();
    await settle();
    const all = bubbles();
    expect(all.map((bubble) => bubble.dataset.block)).toEqual(['user', 'reply', 'reply', 'user', 'reply', 'user', 'reply']);
    expect(all.map((bubble) => stampOf(bubble)?.dataset.messageTime ?? null)).toEqual([
      'user',
      'assistant',
      'assistant',
      'user',
      'assistant',
      // No time from the gateway: no timestamp, and none borrowed from a neighbour.
      null,
      null,
    ]);
  });

  it('is a time element with a machine-readable value, a short label and the full time', async () => {
    render();
    await settle();
    const [, , , sent, answered] = bubbles().map(stampOf);
    expect(sent!.tagName).toBe('TIME');
    expect(sent!.getAttribute('datetime')).toBe(new Date(SENT).toISOString());
    expect(sent!.textContent).toBe(formatMessageTime(SENT, NOW));
    expect(sent!.title).toBe(formatFullMessageTime(SENT));
    expect(sent!.getAttribute('aria-label')).toBe(formatFullMessageTime(SENT));
    expect(sent!.dataset.full).toBe(formatFullMessageTime(SENT));
    // Reachable with the keyboard, so the full time can be shown on focus.
    expect(sent!.tabIndex).toBe(0);
    expect(answered!.getAttribute('datetime')).toBe(new Date(ANSWERED).toISOString());
    // Seconds appear in the full time only.
    expect(sent!.title).toMatch(/\d{1,2}:\d{2}:\d{2}/);
    expect(sent!.textContent).not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
  });

  it('labels an older message by its day', async () => {
    render();
    await settle();
    const first = stampOf(bubbles()[0])!;
    expect(first.textContent).toBe(formatMessageTime(YESTERDAY, NOW));
    expect(first.textContent).toMatch(/^Yesterday /i);
  });

  it('adds nothing to the activity stream', async () => {
    render({ activityDetail: 'expanded' });
    await settle();
    expect(target.querySelectorAll('.iris-activity-item').length).toBeGreaterThan(0);
    expect(target.querySelectorAll('.iris-activity-region time, .iris-activity-item time')).toHaveLength(0);
    // One per bubble with a time: five, not one per stored row.
    expect(stamps()).toHaveLength(5);
  });
});

describe('the setting', () => {
  it('shows no timestamp at all when it is off, and brings them back when turned on', async () => {
    const props = render({ showTimestamps: false });
    await settle();
    expect(bubbles()).toHaveLength(7);
    expect(target.querySelectorAll('time')).toHaveLength(0);
    // Off also means no timer waiting for midnight.
    expect(vi.getTimerCount()).toBe(0);

    props.showTimestamps = true;
    flushSync();
    expect(stamps()).toHaveLength(5);

    props.showTimestamps = false;
    flushSync();
    expect(target.querySelectorAll('time')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the day changes while the chat is open', () => {
  it('updates every label from one timer', async () => {
    render();
    await settle();
    // One timer for the whole chat, however many messages it shows.
    expect(vi.getTimerCount()).toBe(1);
    const sent = stampOf(bubbles()[3])!;
    expect(sent.textContent).toBe(formatMessageTime(SENT, NOW));
    expect(sent.textContent).not.toMatch(/Yesterday/i);

    vi.advanceTimersByTime(12 * 3_600_000 + 1_000);
    flushSync();
    expect(sent.textContent).toMatch(/^Yesterday /i);
    expect(stampOf(bubbles()[0])!.textContent).not.toMatch(/Yesterday/i);
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe('the turn in progress', () => {
  it('shows the start of a reply while it streams and the finish time once it has ended', async () => {
    ipc.getSessionMessages.mockResolvedValue({ data: [] });
    const start = NOW - 60_000;
    let run = createInitialRunState({
      runId: 'run-1',
      agentId: 'agent-alpha',
      sessionId: 'session-1',
      userText: 'Summarize the demo app.',
      nowMs: start,
    });
    run = applyRunStreamPayload(run, frame('run-1', 0, { event: 'run.started' }), start + 1_000);
    run = applyRunStreamPayload(run, frame('run-1', 1, { event: 'message.delta', delta: 'It is ' }), start + 4_000);
    const props = render({ activeRun: run });
    await settle();

    const [user, reply] = bubbles();
    expect(stampOf(user)!.getAttribute('datetime')).toBe(new Date(start).toISOString());
    expect(stampOf(reply)!.getAttribute('datetime')).toBe(new Date(start + 4_000).toISOString());

    run = applyRunStreamPayload(run, frame('run-1', 2, { event: 'message.delta', delta: 'a small app.' }), start + 30_000);
    props.activeRun = run;
    flushSync();
    // Still being written: the start.
    expect(stampOf(bubbles()[1])!.getAttribute('datetime')).toBe(new Date(start + 4_000).toISOString());

    run = applyRunStreamPayload(run, frame('run-1', 3, { event: 'run.completed', output: 'It is a small app.' }), start + 31_000);
    props.activeRun = run;
    flushSync();
    expect(stampOf(bubbles()[1])!.getAttribute('datetime')).toBe(new Date(start + 30_000).toISOString());
    expect(stamps()).toHaveLength(2);
  });
});
