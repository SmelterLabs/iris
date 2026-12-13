// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { SUBAGENT_NEEDS_SESSION_CONNECTION } from '../contextMenus/subagents';
import { secondTick } from '../secondTick.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentState } from '../subagents';
import AgentWorkingPane from './AgentWorkingPane.svelte';

const NOW = 1_800_000_000_000;

let mounted: Record<string, unknown>[] = [];

function worker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-a',
    delegationId: 'del-1',
    depth: 0,
    goal: 'Audit transport reconnect logic',
    status: 'running',
    live: true,
    acceptingSteer: true,
    toolCount: 0,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: NOW - 8000,
    updatedAt: NOW,
    ...overrides,
  };
}

const running = (overrides: Partial<SubagentState> = {}) =>
  worker({
    model: 'anthropic/claude-opus-5-5',
    provider: 'anthropic',
    toolCount: 4,
    lastTool: 'read_file',
    lastToolPreview: 'src/transport.ts',
    ...overrides,
  });

const returned = (overrides: Partial<SubagentState> = {}) =>
  worker({
    subagentId: 'sub-b',
    goal: 'Subagent: CONTEXT: #88 **Check** test coverage',
    model: 'gemini-4-neon',
    status: 'completed',
    live: false,
    acceptingSteer: false,
    toolCount: 3,
    summary: '**Coverage** looks solid across 14 suites.',
    durationSeconds: 12,
    startedAt: NOW - 15000,
    endedAt: NOW - 3000,
    updatedAt: NOW - 3000,
    ...overrides,
  });

interface PaneProps {
  roster: SessionSubagentRoster | null;
  onInspect: (id: string | null) => void;
  onCompare?: (leftId?: string, rightId?: string) => void;
  shift?: number;
  autoTuck?: boolean;
}

/** Mounts the pane with props that can be changed afterwards. */
function render(items: SubagentState[] | null, extra: Partial<PaneProps> = {}) {
  const props = $state<PaneProps>({
    roster: items ? { supported: true, items } : null,
    onInspect: vi.fn(),
    ...extra,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(AgentWorkingPane, { target, props }));
  flushSync();
  return {
    props,
    onInspect: props.onInspect as ReturnType<typeof vi.fn>,
    setItems(next: SubagentState[]) {
      props.roster = { supported: true, items: next };
      flushSync();
    },
  };
}

const pane = () => document.querySelector<HTMLElement>('[data-agent-pane]');
const tick = () => document.querySelector<HTMLButtonElement>('[data-agent-pane-tick]')!;
const island = () => document.querySelector<HTMLElement>('[data-agent-pane-island]')!;
/** Whether the pane's body is out of reach of the pointer and the keyboard. */
const inert = () => island().inert === true || island().hasAttribute('inert');
const pulse = () => document.querySelector('[data-agent-pane-pulse]');
const summary = () =>
  document.querySelector('[data-agent-pane-summary]')?.textContent?.replace(/\s+/g, ' ').trim();
const row = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-agent-pane-row="${id}"]`)!;
const tucked = () => pane()?.dataset.tucked === 'true';

function click(el: HTMLElement) {
  el.click();
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  _resetContextMenuForTest({ desktop: true });
});

afterEach(() => {
  for (const component of mounted) unmount(component);
  mounted = [];
  document.body.innerHTML = '';
  subagentInspection.bindSession(null);
  _resetContextMenuForTest();
  vi.useRealTimers();
});

describe('AgentWorkingPane', () => {
  it('renders nothing at all while the chat has no sub-agents', () => {
    const view = render(null);
    expect(document.body.textContent).toBe('');
    expect(document.querySelector('[data-agent-pane-layer]')).toBeNull();
    expect(pane()).toBeNull();

    view.setItems([]);
    expect(pane()).toBeNull();
    expect(document.querySelector('button')).toBeNull();
    expect(secondTick.running).toBe(false);
  });

  it('slides out by itself when a sub-agent starts', () => {
    const view = render([]);
    expect(pane()).toBeNull();

    view.setItems([running()]);

    expect(pane()).not.toBeNull();
    expect(tucked()).toBe(false);
    expect(tick().getAttribute('aria-expanded')).toBe('true');
    expect(inert()).toBe(false);
    expect(row('sub-a')).not.toBeNull();
  });

  it('is out when mounted on a chat with work in progress, and only a tick when all work is done', () => {
    render([running()]);
    expect(tucked()).toBe(false);

    for (const component of mounted) unmount(component);
    mounted = [];
    document.body.innerHTML = '';

    render([returned()]);
    expect(pane()).not.toBeNull();
    expect(tucked()).toBe(true);
    expect(inert()).toBe(true);
  });

  it('counts a queued sub-agent as work starting', () => {
    const view = render([]);
    view.setItems([worker({ status: 'queued', live: false })]);
    expect(tucked()).toBe(false);
    expect(summary()).toBe('1 agent working');
  });

  it('tucks away and comes back out from the tick, which says which state it is in', () => {
    render([running(), returned()]);
    const handle = tick();
    expect(handle.getAttribute('aria-label')).toBe('Agent pane: 1 working · 1 returned');
    expect(handle.getAttribute('aria-controls')).toBe(island().id);
    expect(handle.getAttribute('aria-expanded')).toBe('true');

    click(handle);
    expect(tucked()).toBe(true);
    expect(pane()!.classList.contains('iris-agent-pane-tucked')).toBe(true);
    expect(handle.getAttribute('aria-expanded')).toBe('false');
    // Nothing in a tucked pane can be reached or clicked; the tick still can.
    expect(inert()).toBe(true);
    expect(island().contains(handle)).toBe(false);

    click(handle);
    expect(tucked()).toBe(false);
    expect(handle.getAttribute('aria-expanded')).toBe('true');
    expect(inert()).toBe(false);
  });

  it('is a real button, so the keyboard reaches it', () => {
    render([running()]);
    expect(tick().tagName).toBe('BUTTON');
    expect(tick().getAttribute('type')).toBe('button');
    expect(tick().tabIndex).toBe(0);
  });

  it('shows the pulsing dot on the tick only while tucked with a sub-agent working', () => {
    const view = render([running(), returned()]);
    // Out: the rows already show the work.
    expect(pulse()).toBeNull();

    click(tick());
    expect(pulse()).not.toBeNull();

    // The work finishes while the pane is tucked.
    view.setItems([
      running({ status: 'completed', live: false, durationSeconds: 9 }),
      returned(),
    ]);
    expect(tucked()).toBe(true);
    expect(pulse()).toBeNull();
  });

  it('stays tucked when more work starts while it is working, and slides out for new work after a pause', () => {
    const view = render([running()]);
    click(tick());
    expect(tucked()).toBe(true);

    // A second worker joins the batch already running: the user's choice stands.
    view.setItems([running(), running({ subagentId: 'sub-c' })]);
    expect(tucked()).toBe(true);

    // Everything returns, then a new batch starts.
    const done = { status: 'completed', live: false, durationSeconds: 5 } as const;
    view.setItems([running(done), running({ subagentId: 'sub-c', ...done })]);
    expect(tucked()).toBe(true);
    view.setItems([
      running(done),
      running({ subagentId: 'sub-c', ...done }),
      running({ subagentId: 'sub-d' }),
    ]);
    expect(tucked()).toBe(false);
  });

  it('summarises the sub-agents in the header', () => {
    const view = render([running(), running({ subagentId: 'sub-c' })]);
    expect(summary()).toBe('2 agents working');

    view.setItems([running(), returned()]);
    expect(summary()).toBe('1 working · 1 returned');

    view.setItems([returned({ subagentId: 'sub-a' }), returned()]);
    expect(summary()).toBe('2 agents returned');

    view.setItems([returned()]);
    expect(summary()).toBe('1 agent returned');

    view.setItems([returned(), returned({ subagentId: 'sub-f', status: 'failed' })]);
    expect(summary()).toBe('1 returned · 1 failed');
  });

  it('shows an open logo per sub-agent in the header, orbiting only on the working ones', () => {
    render([running(), returned()]);
    const logos = Array.from(
      document.querySelectorAll<HTMLElement>('[data-agent-pane-logos] [data-model-logo]'),
    );
    expect(logos).toHaveLength(2);
    expect(logos.map((logo) => logo.dataset.working)).toEqual(['true', 'false']);
    expect(logos.map((logo) => logo.dataset.modelTint)).toEqual(['claude', 'gemini']);
    expect(document.querySelector('[data-agent-pane-more]')).toBeNull();
  });

  it('draws up to three logos, and past that two and a count of the rest', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const view = render(ids.slice(0, 3).map((id) => running({ subagentId: `sub-${id}` })));
    expect(document.querySelectorAll('[data-agent-pane-logos] [data-model-logo]')).toHaveLength(3);
    expect(document.querySelector('[data-agent-pane-more]')).toBeNull();

    view.setItems(ids.map((id) => running({ subagentId: `sub-${id}` })));
    expect(document.querySelectorAll('[data-agent-pane-logos] [data-model-logo]')).toHaveLength(2);
    expect(document.querySelector('[data-agent-pane-more]')?.textContent?.trim()).toBe('+3');
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(5);
  });

  it('offers Compare from two sub-agents up and opens it on the first two', () => {
    const onCompare = vi.fn();
    const view = render([running()], { onCompare });
    expect(document.querySelector('[data-agent-pane-compare]')).toBeNull();

    view.setItems([running(), returned(), running({ subagentId: 'sub-c' })]);
    const compare = document.querySelector<HTMLButtonElement>('[data-agent-pane-compare]')!;
    expect(compare.textContent?.trim()).toBe('Compare');

    click(compare);
    expect(onCompare).toHaveBeenCalledWith('sub-a', 'sub-b');
    // Compare is not the header's collapse control.
    expect(document.querySelector('[data-agent-pane-list]')).not.toBeNull();
  });

  it('has no Compare without a host that can open it', () => {
    render([running(), returned()]);
    expect(document.querySelector('[data-agent-pane-compare]')).toBeNull();
  });

  it('draws each sub-agent as a row: logo, model, elapsed time and one clean status line', () => {
    render([running(), returned()]);

    const live = row('sub-a');
    expect(live.dataset.subagentState).toBe('working');
    expect(live.querySelector('[data-model-logo]')?.getAttribute('data-working')).toBe('true');
    expect(live.querySelector('[data-subagent-model]')?.textContent).toBe('Opus 5.5');
    expect(live.querySelector('[data-subagent-elapsed]')?.textContent).toBe('8s');
    expect(live.querySelector('[data-subagent-line]')?.textContent?.trim()).toBe(
      'read_file: src/transport.ts',
    );

    const done = row('sub-b');
    expect(done.dataset.subagentState).toBe('returned');
    expect(done.querySelector('[data-model-logo]')?.getAttribute('data-working')).toBe('false');
    expect(done.querySelector('[data-subagent-elapsed]')?.textContent).toBe('12s');
    expect(done.querySelector('[data-subagent-line]')?.textContent?.trim()).toBe('Returned · 3 steps');
    // The task, without the prompt's labels or markdown, is the row's tooltip and name.
    expect(done.title).toContain('#88 Check test coverage');
    expect(done.title).not.toContain('**');
    expect(done.getAttribute('aria-label')).toContain('#88 Check test coverage');
  });

  it('keeps a running timer current without a timer of its own once nothing runs', () => {
    const view = render([running()]);
    expect(secondTick.running).toBe(true);
    vi.advanceTimersByTime(3000);
    flushSync();
    expect(row('sub-a').querySelector('[data-subagent-elapsed]')?.textContent).toBe('11s');

    // Tucked, no timer is on screen.
    click(tick());
    expect(secondTick.running).toBe(false);
    click(tick());
    expect(secondTick.running).toBe(true);

    view.setItems([running({ status: 'completed', live: false, durationSeconds: 11 })]);
    expect(secondTick.running).toBe(false);
  });

  it('inspects a row on click, clears it on a second click and swaps on another row', () => {
    const { onInspect } = render([running(), returned()]);

    click(row('sub-a'));
    expect(subagentInspection.inspectedId).toBe('sub-a');
    expect(onInspect).toHaveBeenLastCalledWith('sub-a');
    expect(row('sub-a').getAttribute('aria-pressed')).toBe('true');
    expect(row('sub-a').classList.contains('iris-subagent-row-selected')).toBe(true);
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('false');

    click(row('sub-b'));
    expect(subagentInspection.inspectedId).toBe('sub-b');
    expect(onInspect).toHaveBeenLastCalledWith('sub-b');
    expect(row('sub-a').getAttribute('aria-pressed')).toBe('false');
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('true');

    click(row('sub-b'));
    expect(subagentInspection.inspectedId).toBeNull();
    expect(onInspect).toHaveBeenLastCalledWith(null);
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('false');
    expect(onInspect).toHaveBeenCalledTimes(3);
  });

  it('marks the sub-agent inspected from elsewhere and comes out for it when tucked', () => {
    const { onInspect } = render([running(), returned()]);
    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-collapse]')!);
    click(tick());
    expect(tucked()).toBe(true);

    // What a click on that worker's pill in the chat does.
    subagentInspection.toggle('sub-b');
    flushSync();

    expect(tucked()).toBe(false);
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('true');
    // The pane only follows: the surface that was clicked tells the host.
    expect(onInspect).not.toHaveBeenCalled();

    // Ending the inspection from outside leaves the pane where it is.
    subagentInspection.clear();
    flushSync();
    expect(tucked()).toBe(false);
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('false');
  });

  it('collapses and expands the list from the header chevron', () => {
    render([running(), returned()]);
    const chevron = document.querySelector<HTMLButtonElement>('[data-agent-pane-collapse]')!;
    expect(chevron.getAttribute('aria-expanded')).toBe('true');
    // The chevron's hit area covers the header, so its tooltip carries the count line too.
    expect(chevron.title).toBe('1 working · 1 returned\nCollapse the list');
    expect(chevron.getAttribute('aria-controls')).toBe(
      document.querySelector('[data-agent-pane-list]')!.id,
    );

    click(chevron);
    expect(chevron.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-agent-pane-list]')).toBeNull();
    expect(document.querySelector('[data-agent-pane-row]')).toBeNull();
    // The header still says what is going on.
    expect(summary()).toBe('1 working · 1 returned');
    expect(tucked()).toBe(false);

    click(chevron);
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(2);
  });

  it('stands off the right edge by the width its host reserves there', () => {
    const view = render([running()]);
    // The reserve is taken off the clipping layer, so a tucked pane is cut at that edge.
    const layer = () => document.querySelector<HTMLElement>('[data-agent-pane-layer]')!;
    expect(layer().style.getPropertyValue('--agent-pane-shift')).toBe('0px');

    view.props.shift = 382;
    flushSync();
    expect(layer().style.getPropertyValue('--agent-pane-shift')).toBe('382px');
    expect(pane()!.style.getPropertyValue('--agent-pane-shift')).toBe('');
    expect(layer().contains(pane())).toBe(true);
    expect(tucked()).toBe(false);
  });

  it('tucks itself on a narrow stage and comes back when there is room again', () => {
    const view = render([running()]);
    expect(tucked()).toBe(false);

    view.props.autoTuck = true;
    flushSync();
    expect(tucked()).toBe(true);
    expect(pulse()).not.toBeNull();

    view.props.autoTuck = false;
    flushSync();
    expect(tucked()).toBe(false);
  });

  it('does not slide out over a narrow stage, and leaves a pane the user tucked alone', () => {
    const view = render([], { autoTuck: true });
    view.setItems([running()]);
    expect(tucked()).toBe(true);

    // The tick still works on a narrow stage.
    click(tick());
    expect(tucked()).toBe(false);
    click(tick());
    expect(tucked()).toBe(true);

    // Tucked by hand: more room does not undo it.
    view.props.autoTuck = false;
    flushSync();
    expect(tucked()).toBe(true);
  });
});

describe('right-click on a row of the agent pane', () => {
  it('offers a running worker the same items as its pill, with Stop last and destructive', () => {
    render([running(), returned()], { onCompare: vi.fn() });
    const event = rightClick(row('sub-a'));
    expect(event.defaultPrevented).toBe(true);
    expect(shownMenu()!.getAttribute('aria-label')).toMatch(/^Sub-agent /);
    expect(menuLabels()).toEqual(['Open stream', 'Steer…', 'Compare…', 'Copy output', '—', 'Stop']);
    expect(menuItemById('stop')!.classList.contains('iris-context-danger')).toBe(true);
  });

  it('hides Steer and Stop on a worker that has finished', () => {
    render([running(), returned()]);
    rightClick(row('sub-b'));
    expect(menuLabels()).toEqual(['Open stream', 'Copy output']);
    expect(menuItemById('copy-output')!.disabled).toBe(false);
  });

  it('opens the worker and hands Steer and Stop to its detail view', () => {
    const view = render([running(), returned()]);
    rightClick(row('sub-b'));
    chooseMenuItem('open-stream');
    expect(subagentInspection.inspectedId).toBe('sub-b');
    expect(view.onInspect).toHaveBeenLastCalledWith('sub-b');

    rightClick(row('sub-a'));
    chooseMenuItem('stop');
    expect(view.onInspect).toHaveBeenLastCalledWith('sub-a');
    expect(subagentInspection.command).toEqual({ subagentId: 'sub-a', kind: 'stop' });
  });

  it('shows Steer and Stop off, with the reason, without the session connection', () => {
    const view = render([running()]);
    view.props.roster = { supported: false, items: [running()] };
    flushSync();
    rightClick(row('sub-a'));
    for (const id of ['steer', 'stop']) {
      expect(menuItemById(id)!.disabled).toBe(true);
      expect(menuItemById(id)!.title).toBe(SUBAGENT_NEEDS_SESSION_CONNECTION);
    }
  });

  it('compares the worker with the next one', () => {
    const onCompare = vi.fn();
    render([running(), returned()], { onCompare });
    rightClick(row('sub-b'));
    chooseMenuItem('compare');
    expect(onCompare).toHaveBeenCalledExactlyOnceWith('sub-b', 'sub-a');
  });
});
