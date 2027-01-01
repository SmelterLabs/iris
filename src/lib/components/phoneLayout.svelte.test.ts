// @vitest-environment jsdom
/**
 * The chat on a phone: the message box that rests as one line, the background tasks counted in
 * the header, and the order of the answers to an approval. jsdom does no layout, so sizes are
 * checked in the running app.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHECK_SESSION } from '../../dev/chatWidthFixtures';
import { chipFromHostPath } from '../attachments';
import { getHostCapabilities } from '../attachmentsIpc';
import { backgroundTaskApi } from '../backgroundTasks';
import { getSessionMessages } from '../ipc';
import { createInitialRunState } from '../runs';
import type { ActiveRunState, BackgroundTask, ChatAttachment, RunApprovalRequest } from '../types';
import ApprovalCard from './ApprovalCard.svelte';
import ChatWorkspace from './ChatWorkspace.svelte';

vi.mock('../attachmentsIpc', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getHostCapabilities: vi.fn(async () => ({ uploads: false })),
  getModelVision: vi.fn(async () => null),
  getSentImageThumbnails: vi.fn(async () => []),
  listenUploadProgress: vi.fn(async () => () => {}),
}));
vi.mock('../ipc', () => ({ getSessionMessages: vi.fn(async () => [{ id: 1, role: 'user', content: 'Hello' }]) }));

const SESSION = { ...CHECK_SESSION, model: 'claude-fable-5-2', provider: 'anthropic', projectName: 'Demo App', cwd: '/workspace/demo-app' };
const original = { width: window.innerWidth, height: window.innerHeight };
const mounted: Array<ReturnType<typeof mount>> = [];

const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const box = () => q('[data-composer]')!;
const field = () => q<HTMLTextAreaElement>('[data-composer] textarea')!;
const resting = () => box().classList.contains('iris-composer-one-line');
const buttonTexts = (root: Element) => [...root.querySelectorAll('button')].map((b) => b.textContent?.trim());

function setWindow(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve));
  flushSync();
}

function runningTurn(): ActiveRunState {
  const run = createInitialRunState({
    runId: 'run-1',
    agentId: SESSION.agentId,
    sessionId: SESSION.id,
    userText: 'Tidy the build folder',
    nowMs: Date.now(),
  });
  return { ...run, status: 'running' };
}

async function renderChat(activeRun: ActiveRunState | null = null, attachments: ChatAttachment[] = [], extra: Record<string, unknown> = {}) {
  const noop = vi.fn();
  const onStop = vi.fn(async () => {});
  const props = $state({
    session: SESSION,
    hostName: 'Host',
    historyVersion: 0,
    activeRun,
    draft: '',
    skills: [],
    attachments,
    hosts: [],
    agents: [],
    projects: [],
    favoriteModels: [],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    onDraftChange: (text: string) => {
      props.draft = text;
    },
    onSend: vi.fn(async () => {}),
    onStop,
    onAttachmentsPatch: (_key: string, patch: (chips: ChatAttachment[]) => ChatAttachment[]) => {
      props.attachments = patch(props.attachments);
    },
    onSelectAgent: noop,
    onSelectFolder: noop,
    onSteer: vi.fn(async () => {}),
    onApprove: noop,
    onDismissRun: noop,
    onSelectModel: noop,
    onRefreshModels: noop,
    onToggleFavoriteModel: noop,
    onNewSession: noop,
    onForkSession: noop,
    onRenameSession: noop,
    ...extra,
  });
  mounted.push(mount(ChatWorkspace as never, { target: document.body, props: props as never }));
  await settle();
  await settle();
  return { props, onStop };
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.spyOn(backgroundTaskApi, 'list').mockResolvedValue({ supported: true, tasks: [], sources: [], truncated: false });
  setWindow(384, 832);
});

afterEach(async () => {
  while (mounted.length > 0) await unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setWindow(original.width, original.height);
});

describe('the message box of a phone', () => {
  it('rests as one line that names the folder and the model', async () => {
    await renderChat();
    expect(resting()).toBe(true);
    expect(q('[data-composer-summary]')?.textContent).toBe('Demo App · Fable 5.2');
    expect(q('[aria-label^="Session model"]')).toBeNull();
    expect(q('[data-attach-trigger]')).not.toBeNull();
  });

  it('has its agent, folder and model buttons back once tapped, until something else is', async () => {
    await renderChat();
    const before = field();
    field().focus();
    flushSync();
    expect(resting()).toBe(false);
    expect(q('[aria-label^="Session model"]')).not.toBeNull();
    // The element that took the focus stays, or the keyboard would close again.
    expect(field()).toBe(before);

    box().click();
    flushSync();
    expect(resting()).toBe(false);

    q('[data-transcript-scroll]')!.click();
    flushSync();
    expect(resting()).toBe(true);
    expect(document.activeElement).not.toBe(field());
  });

  it('opens from the arrow, which has nothing to send yet', async () => {
    const { props } = await renderChat();
    q('[data-composer-open]')!.click();
    flushSync();
    expect(document.activeElement).toBe(field());
    expect(resting()).toBe(false);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it('stays open while it holds a draft', async () => {
    const { props } = await renderChat();
    props.draft = 'Look at the log';
    flushSync();
    expect(resting()).toBe(false);
    q('[data-transcript-scroll]')!.click();
    flushSync();
    expect(resting()).toBe(false);
  });

  it('keeps its full size and drops "press Enter" while an agent works', async () => {
    await renderChat(runningTurn());
    expect(resting()).toBe(false);
    expect(field().placeholder).toBe('Send a correction…');
    expect(q('[data-stop-button]')?.getAttribute('aria-label')).toBe('Stop');
  });

  it('shows Stop alone while an agent works, and the ways to send once there is something to send', async () => {
    const { props, onStop } = await renderChat(runningTurn(), [], { onHold: vi.fn() });
    const names = () => [...q('[data-composer-actions]')!.querySelectorAll('button:not([data-context-ring])')]
      .map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim());
    const before = field();
    field().focus();
    flushSync();
    expect(names()).toEqual(['Stop']);

    props.draft = '   ';
    flushSync();
    expect(names()).toEqual(['Stop']);

    props.draft = 'Use the other folder';
    flushSync();
    expect(names()).toEqual(['Send when done', 'Steer', 'Stop']);
    expect(q('[data-hold-button]')!.textContent?.trim()).toBe('When done');
    // The buttons come and go beside the text: the keyboard stays up.
    expect(field()).toBe(before);
    expect(document.activeElement).toBe(before);

    props.draft = '';
    flushSync();
    expect(names()).toEqual(['Stop']);
    expect(document.activeElement).toBe(before);
    q('[data-stop-button]')!.click();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('offers the ways to send for an attachment without text', async () => {
    vi.mocked(getHostCapabilities).mockResolvedValue({ uploads: false, steerAttachments: true } as never);
    await renderChat(runningTurn(), [chipFromHostPath('/workspace/demo-app/notes.txt', false, 'project')], { onHold: vi.fn() });
    expect(q<HTMLButtonElement>('[data-hold-button]')!.disabled).toBe(false);
    expect(q<HTMLButtonElement>('[data-steer-button]')!.disabled).toBe(false);
  });

  it('keeps all three buttons, with their words, in a larger window', async () => {
    setWindow(1280, 800);
    await renderChat(runningTurn(), [], { onHold: vi.fn() });
    expect(buttonTexts(q('[data-composer-actions]')!).filter(Boolean)).toEqual(['Send when done', 'Steer', 'Stop']);
    expect(q<HTMLButtonElement>('[data-steer-button]')!.disabled).toBe(true);
  });

  it('is one line with Stop while an agent works and the phone lies on its side', async () => {
    setWindow(832, 384);
    const { onStop } = await renderChat(runningTurn());
    expect(resting()).toBe(true);
    const stop = [...q('[data-composer-actions]')!.querySelectorAll('button')];
    expect(stop.map((b) => b.getAttribute('aria-label'))).toEqual(['Stop']);
    stop[0].click();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it.each([
    ['text', false],
    ['an attachment', true],
  ])('is one line again after Steer with %s, on its side', async (_what, attached) => {
    vi.mocked(getHostCapabilities).mockResolvedValue({ uploads: false, steerAttachments: true } as never);
    setWindow(832, 384);
    const { props } = await renderChat(runningTurn(), attached ? [chipFromHostPath('/workspace/demo-app/notes.txt', false, 'project')] : []);
    field().focus();
    props.draft = 'Use the other folder';
    flushSync();
    const steer = q<HTMLButtonElement>('[data-steer-button]')!;
    // A tap on the button takes the focus from the text.
    steer.focus();
    steer.click();
    await settle();
    expect(props.onSteer).toHaveBeenCalledOnce();
    expect(props.draft).toBe('');
    expect(props.attachments).toEqual([]);
    expect(resting()).toBe(true);
  });

  it('never rests as one line in a larger window', async () => {
    setWindow(1280, 800);
    await renderChat();
    expect(resting()).toBe(false);
    expect(q('[aria-label^="Session model"]')).not.toBeNull();
  });
});

describe('the background tasks of a phone', () => {
  const task = (over: Partial<BackgroundTask> = {}): BackgroundTask => ({
    id: 'proc-1', agentId: SESSION.agentId, agentName: 'Agent', agentColor: '#38bdf8',
    hostId: SESSION.hostId, hostName: 'Host', profile: 'default', sessionId: SESSION.id, sessionKey: null,
    command: 'pnpm run dev', label: 'pnpm run dev', cwd: null, status: 'running', startedAt: 1,
    exitedAt: null, elapsedSecs: 5, pid: 1, exitCode: null, completionReason: null, detached: false,
    lastOutputLine: '', canStop: true, canPause: false, canResume: false, ...over,
  });

  it('are counted beside the title, which opens and closes their list', async () => {
    vi.mocked(backgroundTaskApi.list).mockResolvedValue({ supported: true, tasks: [task(), task({ id: 'proc-2' })], sources: [], truncated: false });
    await renderChat();
    const count = q('[data-chat-header-row] [data-header-work]')!;
    expect(count.textContent?.trim()).toBe('2');
    expect(count.getAttribute('aria-expanded')).toBe('false');
    expect(q('[data-agent-pane-handle]')).toBeNull();

    count.click();
    flushSync();
    expect(q('[data-agent-pane]')?.dataset.tucked).toBe('false');
    expect(count.getAttribute('aria-expanded')).toBe('true');
    count.click();
    flushSync();
    expect(q('[data-agent-pane]')?.dataset.tucked).toBe('true');
  });

  it('keep their place at the edge of the chat in a larger window', async () => {
    setWindow(1280, 800);
    vi.mocked(backgroundTaskApi.list).mockResolvedValue({ supported: true, tasks: [task()], sources: [], truncated: false });
    await renderChat();
    expect(q('[data-agent-pane]')).not.toBeNull();
    expect(q('[data-header-work]')).toBeNull();
  });
});

describe('the title', () => {
  it('opens the full title and what the pills say, and closes them again', async () => {
    await renderChat();
    const title = q('[data-header-title]')!;
    expect(title.getAttribute('aria-expanded')).toBe('false');
    expect(q('[data-header-details]')).toBeNull();
    title.click();
    flushSync();
    expect(title.getAttribute('aria-expanded')).toBe('true');
    const details = q('[data-header-details]')!.textContent!;
    for (const part of [SESSION.title, SESSION.agentName, 'Host', '/workspace/demo-app']) expect(details).toContain(part);
    title.click();
    flushSync();
    expect(q('[data-header-details]')).toBeNull();
  });

  it('is plain text in a larger window, with the running state in words', async () => {
    await renderChat(runningTurn());
    expect(q('[data-header-running]')?.getAttribute('aria-label')).toBe('Streaming');
    setWindow(1280, 800);
    expect(q('[data-header-title]')).toBeNull();
    expect(q('[data-header-running]')).toBeNull();
    expect(q('[data-chat-header-row]')!.textContent).toContain('Streaming');
  });

  it('shows host › agent in the compact header when multiple hosts are configured', async () => {
    await renderChat(null, [], {
      hostName: 'Lab Server',
      hosts: [
        { id: 'h1', name: 'Workstation', baseUrl: 'http://127.0.0.1:8642', secretRef: '' },
        { id: 'h2', name: 'Lab Server', baseUrl: 'http://10.0.0.5:8642', secretRef: '' },
      ],
    });
    expect(q('[data-header-compact-origin]')!.textContent!.trim()).toBe(`Lab Server › ${SESSION.agentName}`);
  });
});

describe('the actions of a message', () => {
  it('have a button under a finger only', async () => {
    await renderChat();
    expect(q('[data-message-more]')).toBeNull();
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {},
    }));
    await renderChat();
    const more = q('[data-message-more="user"]')!;
    expect(more.getAttribute('aria-label')).toBe('Message actions');
    expect(more.closest('[data-block-id]')).not.toBeNull();
  });

  it('keep their button on a message that is only a picture, while there is something in the menu', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {},
    }));
    vi.mocked(getSessionMessages).mockResolvedValueOnce([
      { id: 1, role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] },
    ] as never);
    const { props } = await renderChat(null, [], { showTimestamps: false, onForkMessage: vi.fn(async () => {}) });
    const bubble = q('[data-block="user"]')!;
    expect(bubble.querySelector('img')).not.toBeNull();
    expect(bubble.querySelector('[data-message-more]')).not.toBeNull();
    // The line stands under the bubble, which keeps the room for it.
    expect(bubble.classList.contains('iris-bubble-meta')).toBe(true);

    Object.assign(props, { onForkMessage: undefined });
    flushSync();
    expect(bubble.querySelector('[data-message-more]')).toBeNull();
    expect(bubble.classList.contains('iris-bubble-meta')).toBe(false);
  });
});

it('puts Approve Once beside Deny on a phone, and the wider scopes after them', () => {
  const approval: RunApprovalRequest = {
    runId: 'run-1', requestId: 'req-1', executionGeneration: 1, tool: 'terminal', command: 'rm -rf build',
    description: null, reason: null, choices: ['once', 'session', 'always', 'deny'], timeoutSeconds: 300,
    requestedAt: Date.now(), expiresAt: Date.now() + 300_000, exactStart: true, expired: null,
  };
  mounted.push(mount(ApprovalCard, {
    target: document.body,
    props: { approval, submitting: false, onRespond: vi.fn(async () => {}) },
  }));
  flushSync();
  const answers = () => buttonTexts(q('[data-approval-actions]')!);
  expect(answers()).toEqual(['Deny', 'Approve Once', 'Always Allow', 'Allow Session']);
  setWindow(1280, 800);
  expect(answers()).toEqual(['Deny', 'Always Allow', 'Allow Session', 'Approve Once']);
});

it('keeps approval scope notes visible on portrait and compact inline on a phone on its side', () => {
  const approval: RunApprovalRequest = {
    runId: 'run-1', requestId: 'req-1', executionGeneration: 1, tool: 'terminal', command: 'rm -rf build',
    description: 'Recursive delete of a folder', reason: null, choices: ['once', 'session', 'always', 'deny'],
    timeoutSeconds: 300, requestedAt: Date.now(), expiresAt: Date.now() + 300_000, exactStart: true, expired: null,
  };
  mounted.push(mount(ApprovalCard, {
    target: document.body,
    props: { approval, submitting: false, onRespond: vi.fn(async () => {}) },
  }));
  flushSync();
  const scope = q('[data-approval-scope]')!;
  expect(scope).not.toBeNull();
  expect(scope.classList.contains('flex-wrap')).toBe(false);

  // Landscape phone: short height uses the horizontal wrapping strip so buttons stay in view.
  setWindow(844, 390);
  expect(scope.classList.contains('flex-wrap')).toBe(true);
});
