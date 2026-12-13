// @vitest-environment jsdom
/**
 * The context ring and Clear context inside the chat view: where the ring sits, what it
 * shows per session, the "Context cleared" divider over the earlier messages, `/clear`,
 * and the states in which clearing is held back.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClearContextState } from '../contextRing';
import { RING_MIN_STAGE_WIDTH } from '../contextRing';
import { createInitialRunState } from '../runs';
import type { SessionMetricsView } from '../statusBar';
import type { ContextHistory, ModelOptionsResponse, PersistedMessage, SessionSummary } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';

const getSessionMessages = vi.hoisted(() => vi.fn());
vi.mock('../ipc', () => ({ getSessionMessages }));
const contextIpc = vi.hoisted(() => ({ getSessionContextHistory: vi.fn(), clearSessionContext: vi.fn() }));
vi.mock('../contextIpc', () => contextIpc);

const OPTIONS: ModelOptionsResponse = { model: 'alpha-large', provider: 'provider-alpha', providers: [] };

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Demo thread',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    projectInferred: false,
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: 'alpha-large',
    provider: 'provider-alpha',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 2,
    source: 'local',
    localOnly: false,
    ...over,
  };
}

function metrics(used: number, max: number): SessionMetricsView {
  return {
    bridgeAvailable: true,
    source: 'last_turn',
    capturedAt: null,
    gatewayNow: null,
    model: 'alpha-large',
    provider: 'provider-alpha',
    tokenScope: 'turn',
    tokens: {
      input: null, prompt: null, output: null, cacheRead: null, cacheWrite: null,
      reasoning: null, total: null, apiCalls: null,
    },
    context: { used, max, estimated: false, maxDefaulted: false, compressions: 0 },
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    fetchedAtMs: 0,
    cacheWarmUntilMs: null,
  } as SessionMetricsView;
}

const history = (over: Partial<ContextHistory> = {}): ContextHistory => ({
  sessionId: 'sess-1',
  supported: true,
  reason: null,
  segments: [],
  truncated: false,
  ...over,
});

const EARLIER: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'What does the demo app do?' },
  { id: 2, role: 'assistant', content: 'It lists the sample projects.' },
];
const CURRENT: PersistedMessage[] = [
  { id: 3, role: 'user', content: 'Start over with the docs site.' },
  { id: 4, role: 'assistant', content: 'Ready for the docs site.' },
];

const mounted: Array<Record<string, unknown>> = [];

function renderChat(overrides: Record<string, unknown> = {}) {
  const props = $state({
    session: session(),
    hostName: 'Host Local',
    activeRun: null as ReturnType<typeof createInitialRunState> | null,
    historyVersion: 0,
    draft: '',
    attachments: [],
    skills: [],
    loadingSkills: false,
    modelOptions: OPTIONS,
    loadingModelOptions: false,
    hosts: [],
    agents: [],
    projects: [],
    onSelectAgent: vi.fn(),
    onSelectFolder: vi.fn(),
    onDraftChange: vi.fn(),
    onAttachmentsPatch: vi.fn(),
    onSend: vi.fn(async () => {}),
    onSteer: vi.fn(async () => {}),
    onStop: vi.fn(async () => {}),
    onApprove: vi.fn(async () => {}),
    onDismissRun: vi.fn(),
    onSelectModel: vi.fn(async () => {}),
    onRefreshModels: vi.fn(),
    favoriteModels: [],
    onToggleFavoriteModel: vi.fn(async () => {}),
    onNewSession: vi.fn(),
    onForkSession: vi.fn(async () => {}),
    onForkMessage: vi.fn(async () => {}),
    onRenameSession: vi.fn(async () => {}),
    directSend: true,
    contextMetrics: metrics(76_800, 400_000) as SessionMetricsView | null,
    clearContext: { available: false, reason: null } as ClearContextState,
    contextEpoch: 0,
    onClearContext: vi.fn(async () => {}),
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ChatWorkspace as never, { target, props } as never));
  flushSync();
  return props;
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const composer = () => document.querySelector<HTMLElement>('[data-composer]')!;
const ring = () => composer().querySelector<HTMLElement>('[data-context-ring]');
const ringButton = () => ring()!.querySelector('button')!;
const popover = () => document.querySelector<HTMLElement>('[data-context-popover]');
const clearButton = () =>
  [...(popover()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Clear context')!;
const dividers = () => [...document.querySelectorAll<HTMLElement>('[data-context-cleared]')];
const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function openRing() {
  ringButton().click();
  await settle();
}

beforeEach(() => {
  getSessionMessages.mockReset();
  getSessionMessages.mockResolvedValue({ data: CURRENT, session_id: 'sess-1' });
  contextIpc.getSessionContextHistory.mockReset();
  contextIpc.getSessionContextHistory.mockResolvedValue(history());
  contextIpc.clearSessionContext.mockReset();
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('the ring in the composer', () => {
  it('sits in the bottom control row, just left of Send', async () => {
    renderChat();
    await settle();
    const send = [...composer().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Send')!;
    expect(ring()).not.toBeNull();
    expect(ring()!.parentElement).toBe(send.parentElement);
    expect(ring()!.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ringButton().getAttribute('aria-label')).toBe('Context window: 19% used, 76.8k of 400k tokens');
  });

  it('is shown in a session without a project, and empty before the first reply', async () => {
    renderChat({
      session: session({ id: 'pending-new', projectName: 'Unassigned', cwd: null, localOnly: true, messageCount: 0 }),
      contextMetrics: null,
    });
    await settle();
    expect(ring()).not.toBeNull();
    expect(ring()!.dataset.tone).toBe('unknown');
    expect(ring()!.querySelector('.context-ring-arc')).toBeNull();
    // A session that is not on a gateway yet asks the gateway nothing.
    expect(contextIpc.getSessionContextHistory).not.toHaveBeenCalled();
  });

  it('updates when another session is opened and after a turn', async () => {
    const props = renderChat({ contextMetrics: metrics(190_000, 200_000) });
    await settle();
    expect(ring()!.dataset.tone).toBe('danger');

    props.session = session({ id: 'sess-2', title: 'Other thread' });
    props.contextMetrics = null;
    await settle();
    expect(ring()!.dataset.tone).toBe('unknown');
    expect(ringButton().getAttribute('aria-label')).not.toMatch(/\d%/);

    props.contextMetrics = metrics(30_000, 200_000);
    await settle();
    expect(ring()!.dataset.tone).toBe('calm');
    expect(ringButton().getAttribute('aria-label')).toContain('15% used');
  });

  it('gives its place away in a narrow window; Send stays', async () => {
    let width = 900;
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    renderChat();
    await settle();
    expect(ring()).not.toBeNull();

    width = RING_MIN_STAGE_WIDTH - 40;
    observers.forEach((cb) => cb());
    await settle();
    expect(ring()).toBeNull();
    expect([...composer().querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Send')).toBe(true);

    width = 900;
    observers.forEach((cb) => cb());
    await settle();
    expect(ring()).not.toBeNull();
    vi.restoreAllMocks();
  });
});

describe('the cleared transcript', () => {
  it('keeps earlier messages above a "Context cleared" divider', async () => {
    contextIpc.getSessionContextHistory.mockResolvedValue(
      history({ segments: [{ segmentId: 'sess-1', clearedAt: 1_700_000_500, messages: EARLIER }] }),
    );
    renderChat();
    await settle();

    expect(contextIpc.getSessionContextHistory).toHaveBeenCalledWith('agent-alpha', 'sess-1', 200);
    expect(dividers()).toHaveLength(1);
    expect(text(dividers()[0])).toContain('Context cleared');
    expect(text(dividers()[0])).toContain('earlier messages are not sent to the model');
    expect(dividers()[0].getAttribute('role')).toBe('separator');

    const all = text(transcript());
    const at = (needle: string) => all.indexOf(needle);
    expect(at('What does the demo app do?')).toBeGreaterThanOrEqual(0);
    expect(at('It lists the sample projects.')).toBeLessThan(at('Context cleared'));
    expect(at('Context cleared')).toBeLessThan(at('Start over with the docs site.'));
  });

  it('ends with the divider when nothing was sent since the clear', async () => {
    getSessionMessages.mockResolvedValue({ data: [], session_id: 'sess-1' });
    contextIpc.getSessionContextHistory.mockResolvedValue(
      history({ segments: [{ segmentId: 'sess-1', clearedAt: null, messages: EARLIER }], truncated: true }),
    );
    renderChat();
    await settle();

    expect(dividers()).toHaveLength(1);
    expect(text(transcript())).toContain('It lists the sample projects.');
    expect(text(transcript())).not.toContain('Fresh session');
    expect(document.querySelector('[data-context-truncated]')).not.toBeNull();
  });

  it('shows no divider in a session that was never cleared', async () => {
    renderChat();
    await settle();
    expect(dividers()).toHaveLength(0);
    expect(document.querySelector('[data-context-truncated]')).toBeNull();
  });

  it('reads the earlier messages once per session, not per turn', async () => {
    const props = renderChat();
    await settle();
    expect(contextIpc.getSessionContextHistory).toHaveBeenCalledTimes(1);

    // A turn ended: the transcript is read again, the cleared history is not.
    props.historyVersion += 1;
    await settle();
    expect(getSessionMessages).toHaveBeenCalledTimes(2);
    expect(contextIpc.getSessionContextHistory).toHaveBeenCalledTimes(1);
  });

  it('moves the transcript above the divider once the context was cleared', async () => {
    const props = renderChat();
    await settle();
    expect(dividers()).toHaveLength(0);

    // What the app does after the gateway cleared the context.
    getSessionMessages.mockResolvedValue({ data: [], session_id: 'sess-1' });
    contextIpc.getSessionContextHistory.mockResolvedValue(
      history({ segments: [{ segmentId: 'sess-1', clearedAt: 1_700_000_900, messages: CURRENT }] }),
    );
    props.contextMetrics = null;
    props.contextEpoch += 1;
    props.historyVersion += 1;
    await settle();

    expect(contextIpc.getSessionContextHistory).toHaveBeenCalledTimes(2);
    expect(dividers()).toHaveLength(1);
    const all = text(transcript());
    expect(all.indexOf('Ready for the docs site.')).toBeLessThan(all.indexOf('Context cleared'));
    // The ring is empty again; the session is the same one.
    expect(ring()!.dataset.tone).toBe('unknown');
    expect(props.session.id).toBe('sess-1');
  });
});

describe('Clear context', () => {
  it('is offered from the ring and reports that it is available', async () => {
    const props = renderChat();
    await settle();
    expect(props.clearContext).toEqual({ available: true, reason: null });

    await openRing();
    expect(clearButton().disabled).toBe(false);
    clearButton().click();
    await settle();
    expect(props.onClearContext).toHaveBeenCalledTimes(1);
  });

  it('runs from /clear', async () => {
    const props = renderChat({ draft: '/clear' });
    await settle();
    const textarea = composer().querySelector('textarea')!;
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(props.onClearContext).toHaveBeenCalledTimes(1);
    expect(props.onSend).not.toHaveBeenCalled();
    expect(props.onDraftChange).toHaveBeenCalledWith('');
  });

  it('is held back while a turn is running', async () => {
    const run = createInitialRunState({ runId: 'run-1', agentId: 'agent-alpha', sessionId: 'sess-1', userText: 'Continue' });
    const props = renderChat({ activeRun: { ...run, status: 'running' } });
    await settle();
    expect(props.clearContext.available).toBe(false);
    expect(props.clearContext.reason).toContain('running turn');

    await openRing();
    expect(clearButton().disabled).toBe(true);
    expect(text(popover())).toContain('Wait for the running turn to finish');
    clearButton().click();
    await settle();
    expect(props.onClearContext).not.toHaveBeenCalled();
  });

  it('is disabled with the reason when the gateway cannot clear context', async () => {
    contextIpc.getSessionContextHistory.mockResolvedValue(history({ supported: false, reason: 'plugin_missing' }));
    const props = renderChat({ draft: '/clear' });
    await settle();
    expect(props.clearContext.available).toBe(false);
    expect(props.clearContext.reason).toContain('iris-gateway-bridge');

    await openRing();
    expect(clearButton().disabled).toBe(true);
    expect(text(popover())).toContain('iris-gateway-bridge');

    // /clear says why instead of sending the text to the agent.
    composer()
      .querySelector('textarea')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(props.onClearContext).not.toHaveBeenCalled();
    expect(props.onSend).not.toHaveBeenCalled();
    expect(text(document.body)).toContain('Install or update the optional iris-gateway-bridge plugin');
  });

  it('explains a host without the session connection, and a failed read', async () => {
    contextIpc.getSessionContextHistory.mockResolvedValue(
      history({ supported: false, reason: 'not_session_connection' }),
    );
    const props = renderChat();
    await settle();
    expect(props.clearContext.reason).toContain('session connection');

    contextIpc.getSessionContextHistory.mockRejectedValue(new Error('gateway restarting'));
    props.session = session({ id: 'sess-2' });
    await settle();
    expect(props.clearContext.available).toBe(false);
    expect(props.clearContext.reason).toContain('Reload the transcript');
  });

  it('shows the gateway’s refusal beside the composer', async () => {
    const props = renderChat({
      onClearContext: vi.fn(async () => {
        throw new Error('This session is still working. Wait for the turn to finish, then clear its context.');
      }),
    });
    await settle();
    await openRing();
    clearButton().click();
    await settle();
    expect(props.onClearContext).toHaveBeenCalledTimes(1);
    expect(text(document.body)).toContain('This session is still working.');
  });
});
