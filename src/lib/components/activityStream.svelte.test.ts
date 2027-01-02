// @vitest-environment jsdom
/**
 * The activity window of one block: the capped list of lines with its own scroll. jsdom
 * does no layout, so each test supplies the geometry (content height, window height, line
 * positions) and checks what the component does with it.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIVITY_WINDOW_ROWS,
  buildHistoryTurns,
  buildLiveTurn,
  describeLiveStatus,
  liveMatchContext,
  mergeTurns,
  type ActivityBlock,
  type ActivityDetailMode,
  type ActivityItem,
  type LiveStatus,
} from '../transcript';
import { applyRunStreamPayload, createInitialRunState } from '../runs';
import type { ActiveRunState, PersistedMessage, RunStreamPayload } from '../types';
import ActivityStream from './ActivityStream.svelte';

const ROW = 20;
const CAP = ACTIVITY_WINDOW_ROWS * ROW;

function tool(index: number, state: 'done' | 'error' | 'running' = 'done'): ActivityItem {
  return {
    kind: 'tool',
    id: `tool-${index}`,
    name: 'read_file',
    summary: `/workspace/demo-app/src/module-${index}.ts`,
    state,
    durationSec: 0.2,
    args: JSON.stringify({ path: `/workspace/demo-app/src/module-${index}.ts` }),
    result: state === 'error' ? JSON.stringify({ error: 'not found' }) : JSON.stringify({ success: true }),
  };
}

function block(count: number, state: ActivityBlock['state'], errorAt: number[] = []): ActivityBlock {
  return {
    kind: 'activity',
    id: 'turn-1/a0',
    items: Array.from({ length: count }, (_, i) => tool(i, errorAt.includes(i) ? 'error' : 'done')),
    state,
    durationSec: 12,
  };
}

interface Props {
  block: ActivityBlock;
  mode: ActivityDetailMode;
  choice: boolean | undefined;
  expandedItems: Record<string, boolean>;
  live: { status: LiveStatus; startedAtMs: number } | null;
  onToggle: (open: boolean) => void;
  onToggleItem: (id: string) => void;
}

let mounted: Record<string, unknown> | null = null;
let transcript: HTMLDivElement | null = null;

/**
 * Layout stand-in: every line is `ROW` tall, the window is as tall as its lines up to the
 * cap, and line rectangles follow the scroll position.
 */
function layOut(win: HTMLElement) {
  const lines = () => win.querySelectorAll('.iris-activity-item').length * ROW;
  Object.defineProperty(win, 'scrollHeight', { configurable: true, get: lines });
  Object.defineProperty(win, 'clientHeight', { configurable: true, get: () => Math.min(lines(), CAP) });
  // Laying out again (lines were added) keeps the position, as a browser does.
  let top = win.scrollTop;
  Object.defineProperty(win, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, lines() - Math.min(lines(), CAP)));
    },
  });
  win.getBoundingClientRect = () => new DOMRect(0, 0, 600, Math.min(lines(), CAP));
  const items = Array.from(win.querySelectorAll<HTMLElement>('.iris-activity-item'));
  items.forEach((item, index) => {
    const line = item.querySelector<HTMLElement>('.iris-activity-line');
    if (line) line.getBoundingClientRect = () => new DOMRect(0, index * ROW - top, 600, ROW);
  });
}

async function settle() {
  flushSync();
  await tick();
  flushSync();
}

async function render(initial: Partial<Props> & { block: ActivityBlock }) {
  document.body.innerHTML = '';
  transcript = document.createElement('div');
  transcript.setAttribute('data-transcript-scroll', '');
  document.body.appendChild(transcript);
  const props = $state<Props>({
    mode: 'compact',
    choice: undefined,
    expandedItems: {},
    live: null,
    onToggle: () => {},
    onToggleItem: () => {},
    ...initial,
  });
  mounted = mount(ActivityStream, { target: transcript, props });
  flushSync();
  const win = () => document.querySelector<HTMLElement>('[data-activity-window]');
  const el = win();
  if (el) layOut(el);
  await settle();
  return {
    props,
    win,
    /** Lay the window out again after lines changed, then let the component react. */
    async update(change: () => void) {
      change();
      flushSync();
      const current = win();
      if (current) layOut(current);
      await settle();
    },
    /** A scroll by the user to a position. */
    async scrollTo(position: number) {
      const current = win()!;
      current.scrollTop = position;
      current.dispatchEvent(new Event('scroll'));
      await settle();
    },
  };
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('below the cap', () => {
  it('is a plain list: not focusable, no fades, no error indicator', async () => {
    const view = await render({ block: block(6, 'running', [2]) });
    const win = view.win()!;
    expect(win.dataset.scrollable).toBe('false');
    expect(win.hasAttribute('tabindex')).toBe(false);
    expect(win.dataset.fadeTop).toBe('false');
    expect(win.dataset.fadeBottom).toBe('false');
    expect(document.querySelector('[data-activity-jump]')).toBeNull();
    expect(win.querySelectorAll('.iris-activity-item')).toHaveLength(6);
  });

  it('does not take over the wheel', async () => {
    const view = await render({ block: block(6, 'running') });
    const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    view.win()!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(transcript!.scrollTop).toBe(0);
  });
});

describe('the cap', () => {
  it('names the row count the stylesheet caps the window at', async () => {
    const view = await render({ block: block(25, 'running') });
    expect(view.win()!.style.getPropertyValue('--iris-activity-rows')).toBe(String(ACTIVITY_WINDOW_ROWS));
  });

  it('turns a long running stream into a labelled, focusable scroll window', async () => {
    const view = await render({ block: block(25, 'running') });
    const win = view.win()!;
    expect(win.dataset.scrollable).toBe('true');
    expect(win.getAttribute('tabindex')).toBe('0');
    expect(win.getAttribute('role')).toBe('group');
    expect(win.getAttribute('aria-label')).toBe('Agent activity, 25 lines');
  });

  it('applies the same window to a finished stream that is listed', async () => {
    // Stored turn, opened by the user.
    const reopened = await render({ block: block(25, 'completed'), choice: true });
    expect(reopened.win()!.dataset.scrollable).toBe('true');
    expect(reopened.win()!.style.getPropertyValue('--iris-activity-rows')).toBe(String(ACTIVITY_WINDOW_ROWS));
    // A finished stream starts at its first line, with more below.
    expect(reopened.win()!.scrollTop).toBe(0);
    expect(reopened.win()!.dataset.fadeTop).toBe('false');
    expect(reopened.win()!.dataset.fadeBottom).toBe('true');
    unmount(mounted!);
    mounted = null;

    // Expanded mode keeps finished streams open; the cap still applies.
    const expanded = await render({ block: block(25, 'completed'), mode: 'expanded' });
    expect(expanded.win()!.dataset.scrollable).toBe('true');
    expect(expanded.win()!.getAttribute('tabindex')).toBe('0');
  });

  it('lists nothing while folded', async () => {
    const view = await render({ block: block(25, 'completed') });
    expect(view.win()).toBeNull();
    expect(document.querySelector('[data-activity-summary]')).not.toBeNull();
  });
});

describe('following the newest line', () => {
  it('stays at the end while lines arrive', async () => {
    const view = await render({ block: block(25, 'running') });
    expect(view.win()!.scrollTop).toBe(25 * ROW - CAP);
    expect(view.win()!.dataset.following).toBe('true');
    expect(view.win()!.dataset.fadeTop).toBe('true');
    expect(view.win()!.dataset.fadeBottom).toBe('false');

    await view.update(() => {
      view.props.block = block(31, 'running');
    });
    expect(view.win()!.scrollTop).toBe(31 * ROW - CAP);
  });

  it('stops when the user scrolls up and resumes at the end', async () => {
    const view = await render({ block: block(25, 'running') });
    await view.scrollTo(100);
    expect(view.win()!.dataset.following).toBe('false');
    expect(view.win()!.dataset.fadeBottom).toBe('true');

    await view.update(() => {
      view.props.block = block(31, 'running');
    });
    expect(view.win()!.scrollTop).toBe(100);

    await view.scrollTo(31 * ROW - CAP);
    expect(view.win()!.dataset.following).toBe('true');
    await view.update(() => {
      view.props.block = block(36, 'running');
    });
    expect(view.win()!.scrollTop).toBe(36 * ROW - CAP);
  });

  it('starts following once a short stream grows past the cap', async () => {
    const view = await render({ block: block(4, 'running') });
    expect(view.win()!.dataset.scrollable).toBe('false');
    await view.update(() => {
      view.props.block = block(18, 'running');
    });
    expect(view.win()!.dataset.scrollable).toBe('true');
    expect(view.win()!.scrollTop).toBe(18 * ROW - CAP);
  });

  it('stops while the user opens the details of a line', async () => {
    let toggled = '';
    const view = await render({ block: block(25, 'running'), onToggleItem: (id) => (toggled = id) });
    view.win()!.querySelector<HTMLButtonElement>('.iris-activity-item button')!.click();
    await settle();
    expect(toggled).toBe('tool-0');
    expect(view.win()!.dataset.following).toBe('false');
  });
});

describe('wheel', () => {
  it('leaves the event alone while the window can scroll that way', async () => {
    const view = await render({ block: block(25, 'completed'), choice: true });
    const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    view.win()!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(transcript!.scrollTop).toBe(0);
  });

  it('hands a gesture that reaches the end on to the transcript', async () => {
    const view = await render({ block: block(25, 'completed'), choice: true });
    Object.defineProperty(transcript!, 'scrollTop', { configurable: true, writable: true, value: 0 });
    const win = view.win()!;
    // The gesture starts inside the window...
    win.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
    await view.scrollTo(25 * ROW - CAP);
    // ...and goes on after the window has reached its end.
    const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    win.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(transcript!.scrollTop).toBe(100);
  });

  it('never cancels a wheel event with Ctrl held (text size)', async () => {
    const view = await render({ block: block(25, 'completed'), choice: true });
    const win = view.win()!;
    win.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
    const wheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
    win.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
  });
});

describe('failed lines out of view', () => {
  it('counts them at the edge they are beyond and scrolls to them on click', async () => {
    const view = await render({ block: block(30, 'completed', [1, 2, 27]), choice: true });
    const jump = (side: string) => document.querySelector<HTMLButtonElement>(`[data-activity-jump="${side}"]`);
    // At the top: lines 1 and 2 are on screen, line 27 is below.
    expect(jump('above')).toBeNull();
    expect(jump('below')!.textContent).toContain('1 error below');

    jump('below')!.click();
    await settle();
    const win = view.win()!;
    expect(win.scrollTop).toBeGreaterThan(0);
    const line = win.querySelectorAll<HTMLElement>('.iris-activity-item')[27].querySelector<HTMLElement>('.iris-activity-line')!;
    const rect = line.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.bottom).toBeLessThanOrEqual(CAP);
    expect(jump('below')).toBeNull();
    expect(jump('above')!.textContent).toContain('2 errors above');
    // The failed line keeps its red marking.
    expect(line.closest('.iris-activity-item')!.getAttribute('data-error')).toBe('true');
  });
});

describe('joined running turn with all steps already stored', () => {
  it('renders the LiveStatusLine instead of folding to Worked while the turn is still running', async () => {
    const stored: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Run tests', timestamp: 600 },
      {
        id: 2,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call-1', function: { name: 'terminal', arguments: '{"command":"pnpm test"}' } }],
        timestamp: 605,
      },
      { id: 3, role: 'tool', tool_call_id: 'call-1', tool_name: 'terminal', content: 'ok', timestamp: 608 },
    ];
    const frame = (seq: number, body: Record<string, unknown>): RunStreamPayload => ({
      agentId: 'agent-alpha',
      runId: 'adm_joined',
      kind: 'frame',
      frame: { event: null, id: String(seq), data: JSON.stringify(body), json: { ...body, seq } },
      error: null,
    });
    let run: ActiveRunState = {
      ...createInitialRunState({
        runId: 'adm_joined',
        agentId: 'agent-alpha',
        sessionId: 'sess-1',
        userText: '',
        origin: 'external',
        noticeText: 'Run tests',
        joined: true,
        nowMs: 1_000_000,
      }),
      status: 'running',
    };
    run = applyRunStreamPayload(
      run,
      frame(1, { event: 'tool.started', tool: 'terminal', preview: 'pnpm test', tool_call_id: 'call-1' }),
      1_000_001,
    );
    run = applyRunStreamPayload(
      run,
      frame(2, { event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-1', duration: 3, result_preview: 'ok' }),
      1_000_004,
    );

    const merged = mergeTurns(
      buildHistoryTurns(stored),
      buildLiveTurn(run),
      liveMatchContext(run, null, stored),
    );
    const activity = merged[0].blocks.find((b): b is ActivityBlock => b.kind === 'activity')!;
    expect(activity.state).toBe('running');

    await render({
      block: activity,
      mode: 'compact',
      live: { status: describeLiveStatus(run), startedAtMs: run.startedAt },
    });

    const el = document.querySelector<HTMLElement>('[data-activity-block]')!;
    expect(el.getAttribute('data-state')).toBe('running');
    expect(el.textContent).toContain('Working');
    expect(el.textContent).not.toContain('Worked ·');
  });
});
