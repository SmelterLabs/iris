// @vitest-environment jsdom
/**
 * The context ring beside the composer's Send button: its colour, what its popover says, how
 * the popover opens and closes, the state for usage that is not known, and its place in the
 * composer's control row. jsdom does no layout, so widths are checked in the running app.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRunStreamPayload, createInitialRunState } from '../runs';
import { toSessionMetricsView, type SessionMetricsView } from '../statusBar';
import type { ActiveRunState, RunStreamPayload, SessionMetrics, SessionSummary } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';
import ContextRing from './ContextRing.svelte';

const rust = vi.hoisted(() => ({
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  listenUploadProgress: vi.fn(),
}));
vi.mock('../attachmentsIpc', async (importOriginal) => ({ ...(await importOriginal<object>()), ...rust }));
const ipc = vi.hoisted(() => ({ getSessionMessages: vi.fn() }));
vi.mock('../ipc', () => ipc);

const NOW = 1_700_000_000_000;

function metrics(overrides: Partial<SessionMetrics> = {}): SessionMetricsView {
  return toSessionMetricsView(
    {
      bridgeAvailable: true,
      source: 'last_turn',
      capturedAt: NOW / 1000,
      gatewayNow: NOW / 1000,
      model: 'alpha-large',
      provider: 'provider-alpha',
      tokenScope: 'turn',
      tokens: { input: 1200, prompt: 76800, output: 640, cacheRead: 72000, cacheWrite: 2800, reasoning: null, total: 77440, apiCalls: 2 },
      context: { used: 76_800, max: 400_000, estimated: false, maxDefaulted: false, compressions: 0 },
      cache: { warmUntil: null, tier: null, confidence: null, reason: null },
      ...overrides,
    },
    NOW,
  );
}

/** Figures for a window of 200k tokens filled to `percent`. */
const filled = (percent: number, max = 200_000) =>
  metrics({ context: { used: (max * percent) / 100, max, estimated: false, maxDefaulted: false, compressions: 0 } });

let mounted: Array<Record<string, unknown>> = [];

function renderRing(initial: { metrics: SessionMetricsView | null; sessionModel?: string | null }) {
  const props = $state({ lastUsage: null, sessionModel: 'alpha-large' as string | null, ...initial });
  mounted.push(mount(ContextRing as never, { target: document.body, props: props as never }) as Record<string, unknown>);
  flushSync();
  return props;
}

const ring = () => document.querySelector<HTMLButtonElement>('[data-context-ring]')!;
const popover = () => document.querySelector<HTMLElement>('[data-context-popover]');
const arc = () => ring().querySelector('.context-ring-arc')!.getAttribute('stroke-dasharray');

/** `pointerenter` and `pointerleave` do not bubble: they are sent to the element that listens. */
function pointer(type: 'pointerenter' | 'pointerleave', el: Element, relatedTarget: Element | null = null) {
  el.dispatchEvent(new MouseEvent(type, { relatedTarget }));
  flushSync();
}
const hover = () => pointer('pointerenter', ring().parentElement!);
const unhover = (to: Element | null = null) => pointer('pointerleave', ring().parentElement!, to);

function press(el: Element) {
  el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  flushSync();
}

function click() {
  ring().click();
  flushSync();
}

function key(name: string, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

beforeEach(() => {
  rust.getHostCapabilities.mockResolvedValue(null);
  rust.getModelVision.mockResolvedValue(null);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.listenUploadProgress.mockResolvedValue(() => {});
  ipc.getSessionMessages.mockResolvedValue({ data: [] });
});

afterEach(() => {
  for (const component of mounted) void unmount(component);
  mounted = [];
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('ring colour', () => {
  it.each([
    [0, 'ok', '0 100'],
    [1, 'ok', '4 100'],
    [49, 'ok', '49 100'],
    [50, 'warn', '50 100'],
    [79, 'warn', '79 100'],
    [80, 'danger', '80 100'],
    [100, 'danger', '100 100'],
  ])('at %i%% is %s and drawn %s', (percent, level, dash) => {
    renderRing({ metrics: filled(percent) });
    expect(ring().dataset.level).toBe(level);
    expect(ring().dataset.percent).toBe(String(percent));
    expect(arc()).toBe(dash);
    // Colour is never the only signal: the name gives the number.
    expect(ring().getAttribute('aria-label')).toContain(`${percent}% used`);
  });

  it('starts the arc at 12 o’clock and runs it clockwise', () => {
    renderRing({ metrics: filled(42) });
    expect(ring().querySelector('.context-ring-arc')!.getAttribute('transform')).toBe('rotate(-90 9 9)');
  });
});

describe('details', () => {
  it('is a real button whose name carries the percent and the token figures', () => {
    renderRing({ metrics: metrics() });
    expect(ring().tagName).toBe('BUTTON');
    expect(ring().type).toBe('button');
    expect(ring().getAttribute('aria-label')).toBe(
      'Context window: 19% used, 76.8k of 400k tokens, 323k remaining, Alpha Large',
    );
    expect(ring().getAttribute('aria-expanded')).toBe('false');
    expect(popover()).toBeNull();
  });

  it('lists the percent, the tokens against the window, what is left, the model and the turn’s tokens', () => {
    renderRing({ metrics: metrics() });
    hover();
    const panel = popover()!;
    expect(panel.classList.contains('iris-float')).toBe(true);
    expect(panel.parentElement).toBe(document.body);
    expect(panel.querySelector('[data-context-headline]')!.textContent!.trim()).toBe('19% used');
    const rows = [...panel.querySelectorAll('dt')].map((dt) => `${dt.textContent}: ${dt.nextElementSibling!.textContent}`);
    expect(rows).toEqual([
      'In context: 76.8k of 400k tokens',
      'Remaining: 323k tokens',
      'Window of: Alpha Large',
    ]);
    expect(panel.querySelector('dd')!.title).toBe('76,800 of 400,000 tokens');
    expect(panel.textContent).toContain('Last turn: input 1,200 · output 640 · cached 72,000 · cache write 2,800');
    expect(panel.dataset.level).toBe('ok');
  });
});

describe('opening and closing', () => {
  it('shows on hover and goes when the pointer leaves', () => {
    renderRing({ metrics: metrics() });
    hover();
    expect(popover()!.dataset.pinned).toBe('false');
    expect(ring().getAttribute('aria-expanded')).toBe('false');
    unhover();
    expect(popover()).toBeNull();
  });

  it('stays while the pointer crosses from the ring to the popover', () => {
    renderRing({ metrics: metrics() });
    hover();
    unhover(popover());
    expect(popover()).not.toBeNull();
    pointer('pointerleave', popover()!, document.body);
    expect(popover()).toBeNull();
  });

  it('shows on keyboard focus and goes on blur', () => {
    renderRing({ metrics: metrics() });
    ring().focus();
    flushSync();
    expect(popover()).not.toBeNull();
    ring().blur();
    flushSync();
    expect(popover()).toBeNull();
  });

  it('steps aside on Escape without taking the key from anything else', () => {
    renderRing({ metrics: metrics() });
    hover();
    const event = key('Escape');
    expect(popover()).toBeNull();
    expect(event.defaultPrevented).toBe(false);
    // The next visit shows it again.
    unhover();
    hover();
    expect(popover()).not.toBeNull();
  });

  it('pins on click and stays after the pointer and the focus have gone', () => {
    renderRing({ metrics: metrics() });
    hover();
    click();
    expect(popover()!.dataset.pinned).toBe('true');
    expect(ring().getAttribute('aria-expanded')).toBe('true');
    expect(ring().getAttribute('aria-controls')).toBe(popover()!.id);
    unhover();
    ring().blur();
    flushSync();
    expect(popover()).not.toBeNull();
    // A press inside the popover (to select a figure) keeps it.
    press(popover()!);
    expect(popover()).not.toBeNull();
  });

  it('closes a pinned popover on Escape and keeps the key to itself', () => {
    renderRing({ metrics: metrics() });
    click();
    const event = key('Escape');
    expect(popover()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(ring().getAttribute('aria-expanded')).toBe('false');
  });

  it('closes a pinned popover on a press outside', () => {
    renderRing({ metrics: metrics() });
    click();
    press(document.body);
    expect(popover()).toBeNull();
  });

  it('closes a pinned popover on a press outside that leaves the focus on the ring', () => {
    renderRing({ metrics: metrics() });
    ring().focus();
    click();
    expect(popover()).not.toBeNull();
    // A drag handle or a control that cancels its mousedown does not take the focus away.
    press(document.body);
    expect(document.activeElement).toBe(ring());
    expect(popover()).toBeNull();
    expect(ring().getAttribute('aria-expanded')).toBe('false');
    // Hovering or focusing the ring again shows the details as before.
    hover();
    expect(popover()!.dataset.pinned).toBe('false');
  });

  it('closes a pinned popover on a second click, even with the pointer still on the ring', () => {
    renderRing({ metrics: metrics() });
    hover();
    ring().focus();
    click();
    expect(popover()).not.toBeNull();
    click();
    expect(popover()).toBeNull();
    click();
    expect(popover()!.dataset.pinned).toBe('true');
  });

  it('runs no timer, open or closed', () => {
    vi.useFakeTimers();
    try {
      renderRing({ metrics: metrics() });
      hover();
      click();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('usage that is not known', () => {
  it.each([
    ['before the first reply', null, 'after its next reply'],
    ['when the gateway does not report usage', metrics({ bridgeAvailable: false, source: 'none', context: null }), 'iris-gateway-bridge'],
    ['when the gateway has no size yet', metrics({ source: 'stored', context: null }), 'after the next turn'],
    ['when no window size is reported', filled(10, 0), 'after the next turn'],
  ])('shows an empty muted ring %s', (_name, value, reason) => {
    renderRing({ metrics: value });
    expect(ring().dataset.level).toBe('unknown');
    expect(ring().dataset.percent).toBe('');
    expect(arc()).toBe('0 100');
    expect(ring().getAttribute('aria-label')).toMatch(/^Context window: usage is not available yet\./);
    expect(ring().getAttribute('aria-label')).not.toMatch(/\d\s*%/);
    hover();
    expect(popover()!.querySelector('[data-context-headline]')!.textContent!.trim()).toBe('Usage is not available yet');
    expect(popover()!.textContent).toContain(reason);
    expect(popover()!.textContent).not.toMatch(/\d\s*%/);
  });
});

describe('following the session', () => {
  it('drops the figures of the session that was open before', () => {
    const props = renderRing({ metrics: filled(85) });
    click();
    expect(ring().dataset.level).toBe('danger');
    // Another session comes into view; nothing is known about it yet.
    props.metrics = null;
    props.sessionModel = 'alpha-small';
    flushSync();
    expect(ring().dataset.level).toBe('unknown');
    expect(arc()).toBe('0 100');
    expect(popover()!.textContent).not.toMatch(/85|170k/);
    expect(popover()!.textContent).toContain('Usage is not available yet');
    expect(popover()!.textContent).toContain('Alpha Small');
  });

  it('updates after a turn', () => {
    const props = renderRing({ metrics: filled(42) });
    hover();
    props.metrics = filled(64);
    flushSync();
    expect(ring().dataset.level).toBe('warn');
    expect(arc()).toBe('64 100');
    expect(popover()!.textContent).toContain('64% used');
    expect(popover()!.textContent).toContain('128k of 200k tokens');
  });

  it('updates when the model changes and its window is another size', () => {
    const props = renderRing({ metrics: filled(60) });
    hover();
    expect(popover()!.textContent).toContain('120k of 200k tokens');

    // The session is set to another model: the figures say which model they belong to.
    props.sessionModel = 'beta-wide';
    flushSync();
    expect(popover()!.textContent).toContain('Window of Alpha Large');
    expect(popover()!.textContent).toContain('This session is set to Beta Wide.');

    // Its first turn reports the new window: same tokens, a larger window, a smaller share.
    props.metrics = metrics({
      model: 'beta-wide',
      context: { used: 120_000, max: 1_000_000, estimated: false, maxDefaulted: false, compressions: 0 },
    });
    flushSync();
    expect(ring().dataset.level).toBe('ok');
    expect(arc()).toBe('12 100');
    expect(popover()!.textContent).toContain('120k of 1M tokens');
    expect(popover()!.textContent).toContain('Beta Wide');
    expect(popover()!.textContent).not.toContain('is set to');
  });
});

describe('in the composer', () => {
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
    model: 'alpha-large',
    provider: 'provider-alpha',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    source: 'api_server',
  };

  function renderChat(over: Record<string, unknown> = {}) {
    const noop = vi.fn();
    const props = $state({
      session: SESSION,
      hostName: 'Local Host',
      activeRun: null as ActiveRunState | null,
      historyVersion: 0,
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
      sessionMetrics: null as SessionMetricsView | null,
      lastUsage: null,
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
    mounted.push(mount(ChatWorkspace as never, { target: document.body, props: props as never }) as Record<string, unknown>);
    flushSync();
    return props;
  }

  function runningTurn(): ActiveRunState {
    const frame: RunStreamPayload = {
      agentId: 'agent-alpha',
      runId: 'run-1',
      kind: 'frame',
      frame: { event: null, id: '0', data: '{"event":"run.started"}', json: { event: 'run.started', seq: 0 } },
      error: null,
    };
    return applyRunStreamPayload(
      createInitialRunState({ runId: 'run-1', agentId: 'agent-alpha', sessionId: 'session-1', userText: 'Go on.', nowMs: NOW }),
      frame,
      NOW + 1000,
    );
  }

  const actions = () => document.querySelector<HTMLElement>('[data-composer] [data-composer-actions]')!;
  const actionNames = () =>
    [...actions().querySelectorAll('button')].map((button) =>
      button.hasAttribute('data-context-ring') ? 'ring' : button.textContent!.trim(),
    );

  it('sits in the control row at the right, immediately before Send', () => {
    renderChat({ sessionMetrics: metrics() });
    expect(document.querySelectorAll('[data-context-ring]')).toHaveLength(1);
    expect(actionNames()).toEqual(['ring', 'Send']);
    expect(actions().parentElement!.lastElementChild).toBe(actions());
    expect(ring().dataset.level).toBe('ok');
    expect(ring().getAttribute('aria-label')).toContain('19% used, 76.8k of 400k tokens');
  });

  it('shows Send as an arrow, and keeps the words when sending also forks', () => {
    const props = renderChat({ directSend: true }) as Record<string, unknown>;
    const send = () => actions().querySelector<HTMLButtonElement>('.iris-btn-primary')!;
    expect(send().hasAttribute('data-send-circle')).toBe(true);
    expect(send().querySelector('.sr-only')!.textContent).toBe('Send');
    expect(send().title).toBe('Send (Enter)');

    props.directSend = false;
    flushSync();
    expect(send().hasAttribute('data-send-circle')).toBe(false);
    expect(send().querySelector('.sr-only')).toBeNull();
    expect(send().textContent!.trim()).toBe('Fork & Send');
  });

  it('stays beside the button through Send, Steer and Stop', () => {
    const props = renderChat({ sessionMetrics: metrics() });
    const before = ring();
    props.activeRun = runningTurn();
    flushSync();
    expect(actionNames()).toEqual(['ring', 'Steer', 'Stop']);
    // The same element: an open popover survives the change of buttons.
    expect(ring()).toBe(before);
    props.activeRun = null;
    flushSync();
    expect(actionNames()).toEqual(['ring', 'Send']);
    expect(ring()).toBe(before);
  });

  it('is there for a new session, empty until the first reply', () => {
    renderChat({ session: { ...SESSION, localOnly: true } });
    expect(ring().dataset.level).toBe('unknown');
    expect(ring().getAttribute('aria-label')).not.toMatch(/\d\s*%/);
  });

  it('follows the session in view and its model', () => {
    const props = renderChat({ sessionMetrics: filled(85) });
    expect(ring().dataset.level).toBe('danger');
    props.session = { ...SESSION, id: 'session-2', model: 'alpha-small' };
    props.sessionMetrics = null;
    flushSync();
    expect(ring().dataset.level).toBe('unknown');
    hover();
    expect(popover()!.textContent).toContain('Alpha Small');
    expect(popover()!.textContent).not.toMatch(/85|170k/);
  });

  it('lets the setup controls give way, and moves the ring and Send to a second line before they are covered', () => {
    renderChat({ sessionMetrics: metrics() });
    const row = actions().parentElement!;
    expect(row.classList.contains('flex')).toBe(true);
    expect(row.classList.contains('flex-wrap')).toBe(true);
    // The right-hand group never shrinks, and the ring's own box does not either.
    expect(actions().classList.contains('shrink-0')).toBe(true);
    expect(ring().parentElement!.classList.contains('shrink-0')).toBe(true);
    // The left-hand group is the one that gives way.
    const left = row.firstElementChild as HTMLElement;
    expect(left.classList.contains('min-w-0')).toBe(true);
    expect(left.classList.contains('overflow-x-auto')).toBe(true);
    expect(left.contains(ring())).toBe(false);
  });
});
