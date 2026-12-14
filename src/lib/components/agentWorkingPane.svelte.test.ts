// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { SUBAGENT_NEEDS_SESSION_CONNECTION } from '../contextMenus/subagents';
import { secondTick } from '../secondTick.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentState } from '../subagents';
import { groupSubagentBatches, type AnchoredSubagentBatches } from '../subagentView';
import AgentWorkingPane from './AgentWorkingPane.svelte';
import paneSource from './AgentWorkingPane.svelte?raw';
import rowSource from './SubagentRow.svelte?raw';

const NOW = 1_800_000_000_000;

let mounted: Record<string, unknown>[] = [];

/** The component's stylesheet. */
const styleOf = (source: string) => source.slice(source.indexOf('<style>'));

/** The declarations of one rule of a component's stylesheet. */
function rule(source: string, selector: string): string {
  const css = styleOf(source);
  const start = css.indexOf(`${selector} {`);
  expect([selector, start >= 0]).toEqual([selector, true]);
  return css.slice(start, css.indexOf('}', start));
}

/** One length of a rule, in pixels: `px(rule, 'gap')`. For `padding`, its values in order. */
function px(declarations: string, property: string): number[] {
  const match = new RegExp(`(?:^|[\\s;{])${property}:\\s*([^;]+);`).exec(declarations);
  expect([property, match !== null]).toEqual([property, true]);
  return match![1].trim().split(/\s+/).map((value) => Number.parseFloat(value));
}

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
  sessionKey?: string;
  roster: SessionSubagentRoster | null;
  anchored?: AnchoredSubagentBatches | null;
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
const layer = () => document.querySelector<HTMLElement>('[data-agent-pane-layer]')!;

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
  localStorage.clear();
  subagentInspection.clear();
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

  it('shows the latest run even when it finished before the chat opened', () => {
    render([running()]);
    expect(tucked()).toBe(false);

    for (const component of mounted) unmount(component);
    mounted = [];
    document.body.innerHTML = '';

    render([returned()]);
    expect(pane()).not.toBeNull();
    expect(tucked()).toBe(false);
    expect(inert()).toBe(false);
  });

  it('remembers a dismissal across chat switches until a different run arrives', () => {
    const view = render([running()], { sessionKey: 'agent-a::chat' });
    click(tick());
    const finished = returned({ subagentId: 'sub-a' });
    view.setItems([finished]);
    expect(tucked()).toBe(true);

    function revisit(sessionKey: string) {
      for (const component of mounted) unmount(component);
      mounted = [];
      document.body.innerHTML = '';
      return render([finished], { sessionKey });
    }
    revisit('agent-b::chat');
    expect(tucked()).toBe(false);
    const back = revisit('agent-a::chat');
    expect(tucked()).toBe(true);
    back.setItems([finished, returned({ delegationId: 'del-2', startedAt: NOW })]);
    expect(tucked()).toBe(false);
    expect(row('sub-b')).not.toBeNull();
  });

  it('expands a closed pane for a new task while the previous one is still running', () => {
    const view = render([running()]);
    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-collapse]')!);
    click(tick());
    const next = { subagentId: 'next', delegationId: 'del-2', startedAt: NOW };
    view.setItems([running(), running(next)]);
    expect(tucked()).toBe(false);
    expect(row('next')).not.toBeNull();
    view.setItems([returned({ subagentId: 'sub-a' }), returned(next)]);
    expect(tucked()).toBe(false);
    expect(row('next')).not.toBeNull();
    expect(row('sub-a')).toBeNull();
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
      running({ subagentId: 'sub-d', delegationId: 'del-2', startedAt: NOW }),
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

describe('where the agent pane stands on the stage', () => {
  it('is centred on the right edge, tucked or out, with one transform for both moves', () => {
    const base = rule(paneSource, '.iris-agent-pane');
    expect(base).toMatch(/top:\s*50%;/);
    expect(base).not.toMatch(/top:\s*\d+px/);
    expect(base).toMatch(/--agent-pane-x:\s*0px;/);
    expect(base).toMatch(/transform:\s*translate\(var\(--agent-pane-x\), -50%\);/);

    // Tucking changes only how far the pane is slid, never the centring.
    const away = rule(paneSource, '.iris-agent-pane-tucked');
    expect(away).toMatch(/--agent-pane-x:\s*calc\(100% - var\(--agent-pane-tick\)\);/);
    expect(away).not.toMatch(/transform|top:/);

    // A pane that has just appeared slides in at the height it will rest at.
    const css = styleOf(paneSource);
    const entering = css.slice(css.indexOf('@starting-style'), css.indexOf('.iris-agent-pane-tick {'));
    expect(entering).toMatch(/\.iris-agent-pane \{\s*transform:\s*translate\(calc\(100% \+ 16px\), -50%\);/);
  });

  it('slides without motion under prefers-reduced-motion', () => {
    const css = styleOf(paneSource);
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.iris-agent-pane-layer,\s*\.iris-agent-pane,[^{]*\{\s*transition:\s*none;/);
    expect(reduced).toMatch(/\.iris-agent-pane-pulse \{\s*animation:\s*none;/);
  });

  it('is never taller than the stage: the list scrolls instead of being cut', () => {
    // The stage, not the window, is what the pane is measured against.
    expect(rule(paneSource, '.iris-agent-pane-layer')).toMatch(/container-type:\s*size;/);
    expect(rule(paneSource, '.iris-agent-pane-glow')).toMatch(
      /max-height:\s*calc\(100cqh - 2 \* var\(--agent-pane-edge\)\);/,
    );
    expect(styleOf(paneSource)).not.toMatch(/\d(?:vh|dvh|svh|lvh)\b/);

    // The height the stage cannot give is taken from the list alone.
    const island = rule(paneSource, '.iris-agent-pane-island');
    expect(island).toMatch(/flex-direction:\s*column;/);
    expect(island).toMatch(/min-height:\s*0;/);
    expect(rule(paneSource, '.iris-agent-pane-head')).toMatch(/flex:\s*none;/);
    const list = rule(paneSource, '.iris-agent-pane-list');
    expect(list).toMatch(/flex:\s*0 1 auto;/);
    expect(list).toMatch(/min-height:\s*0;/);
    expect(list).toMatch(/overflow-y:\s*auto;/);
  });

  it('grows to fit its rows: the stage is the only cap on the list', () => {
    // No fixed height anywhere between the stage and the rows.
    for (const selector of ['.iris-agent-pane-list', '.iris-agent-pane-island', '.iris-agent-pane-glow']) {
      const declarations = rule(paneSource, selector);
      expect([selector, /(?:^|[\s;{])(?:max-)?height:\s*\d+px/.test(declarations)]).toEqual([selector, false]);
    }
    expect(styleOf(paneSource)).not.toMatch(/360px/);
    // A row keeps its height in a list that has to scroll.
    expect(styleOf(paneSource)).toMatch(/\.iris-agent-pane-list > :global\(\*\),[^{]*\{\s*flex:\s*none;/);
    // The resize handle lies over the list's padding and adds no height.
    expect(rule(paneSource, '.iris-agent-pane-resize')).toMatch(/position:\s*absolute;/);
    expect(rule(paneSource, '.iris-agent-pane-island')).toMatch(/position:\s*relative;/);

    // A height set by hand is still under the stage's cap, and hands the list the room.
    const sized = rule(paneSource, '.iris-agent-pane-sized');
    expect(sized).toMatch(/height:\s*var\(--agent-pane-height\);/);
    expect(sized).not.toMatch(/max-height/);
  });

  it('keeps its room when pulled out on a narrow stage, lying over what is docked beside it', () => {
    const view = render([running(), returned()], { onCompare: vi.fn(), shift: 392 });
    const over = () => layer().classList.contains('iris-agent-pane-layer-over');
    expect(over()).toBe(false);

    // The stage becomes too narrow: tucked, the pane stays clear of the reserved room.
    view.props.autoTuck = true;
    flushSync();
    expect(tucked()).toBe(true);
    expect(over()).toBe(false);

    // Pulled out by hand, it is laid out in its own room, not in what is left of the stage.
    click(tick());
    expect(tucked()).toBe(false);
    expect(over()).toBe(true);
    expect(layer().style.getPropertyValue('--agent-pane-shift')).toBe('392px');
    expect(document.querySelector('[data-agent-pane-compare]')).not.toBeNull();

    click(tick());
    expect(over()).toBe(false);

    // With room for both panes the pane never lies over its neighbour.
    click(tick());
    view.props.autoTuck = false;
    flushSync();
    expect(tucked()).toBe(false);
    expect(over()).toBe(false);

    const wide = rule(paneSource, '.iris-agent-pane-layer-over');
    expect(wide).toMatch(
      /right:\s*min\(var\(--agent-pane-shift, 0px\), max\(0px, 100% - var\(--agent-pane-room\)\)\);/,
    );
    // Above the layer of a tucked pane, so the pane is not drawn under its neighbour.
    expect(px(wide, 'z-index')[0]).toBeGreaterThan(px(rule(paneSource, '.iris-agent-pane-layer'), 'z-index')[0]);
  });

  it('gives up the count line, then the logos, before Compare or the chevron', () => {
    for (const fixed of ['.iris-agent-pane-logos', '.iris-agent-pane-compare', '.iris-agent-pane-chevron']) {
      expect([fixed, /flex:\s*none;/.test(rule(paneSource, fixed))]).toEqual([fixed, true]);
    }
    expect(rule(paneSource, '.iris-agent-pane-compare')).toMatch(/white-space:\s*nowrap;/);
    const title = rule(paneSource, '.iris-agent-pane-title');
    expect(title).toMatch(/flex:\s*1;/);
    expect(title).toMatch(/min-width:\s*0;/);
    expect(title).toMatch(/text-overflow:\s*ellipsis;/);

    const css = styleOf(paneSource);
    const narrow = css.slice(css.indexOf('@container (max-width:'));
    expect(narrow).toMatch(/^@container \(max-width: \d+px\) \{\s*\.iris-agent-pane-logos \{\s*display:\s*none;/);
  });
});

describe('how compact the agent pane is', () => {
  it('draws a row no taller than its two lines of text, with a small logo beside them', () => {
    render([running(), returned()]);
    const live = row('sub-a');
    const logo = live.querySelector<HTMLElement>('[data-model-logo]')!;
    expect(Number.parseFloat(logo.style.getPropertyValue('--model-logo-size'))).toBeLessThanOrEqual(15);
    // The logo is beside the text, not above the status line.
    expect(logo.parentElement).toBe(live);
    const body = live.querySelector('.iris-subagent-row-body')!;
    expect(body.querySelector('[data-subagent-model]')).not.toBeNull();
    expect(body.querySelector('[data-subagent-elapsed]')).not.toBeNull();
    expect(body.querySelector('[data-subagent-line]')).not.toBeNull();

    const base = rule(rowSource, '.iris-subagent-row');
    expect(base).toMatch(/align-items:\s*center;/);
    expect(base).not.toMatch(/flex-direction:\s*column;/);
    expect(Math.max(...px(base, 'padding'))).toBeLessThanOrEqual(9);
    expect(px(base, 'padding')[0]).toBeLessThanOrEqual(5);
    expect(px(base, 'gap')[0]).toBeLessThanOrEqual(8);
    expect(px(base, 'line-height')[0]).toBeLessThanOrEqual(1.35);
    // The status line needs no indent of its own to line up with the name.
    expect(rule(rowSource, '.iris-subagent-row-line')).not.toMatch(/padding-left/);
    expect(rule(rowSource, '.iris-subagent-row-body')).toMatch(/min-width:\s*0;/);
  });

  it('packs the list and the header tightly enough for four workers and more', () => {
    render(['a', 'b', 'c', 'd', 'e'].map((id) => running({ subagentId: `sub-${id}` })));
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(5);
    for (const logo of document.querySelectorAll<HTMLElement>('[data-agent-pane-logos] [data-model-logo]')) {
      expect(Number.parseFloat(logo.style.getPropertyValue('--model-logo-size'))).toBeLessThanOrEqual(14);
    }

    const list = rule(paneSource, '.iris-agent-pane-list');
    expect(px(list, 'gap')[0]).toBeLessThanOrEqual(3);
    expect(Math.max(...px(list, 'padding'))).toBeLessThanOrEqual(6);
    expect(Math.max(...px(rule(paneSource, '.iris-agent-pane-head'), 'padding'))).toBeLessThanOrEqual(10);
    expect(px(rule(paneSource, '.iris-agent-pane-island'), 'width')[0]).toBeLessThanOrEqual(320);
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
    expect(menuItemById('copy-output')!.getAttribute('aria-disabled')).toBeNull();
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
      expect(menuItemById(id)!.getAttribute('aria-disabled')).toBe('true');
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

/** Two finished runs and a third with work in progress, each from its own delegation. */
function threeRuns(): SubagentState[] {
  return [
    returned({ subagentId: 'old-a', delegationId: 'del-1', startedAt: NOW - 900_000 }),
    returned({ subagentId: 'old-b', delegationId: 'del-1', startedAt: NOW - 900_000 }),
    returned({ subagentId: 'mid-a', delegationId: 'del-2', startedAt: NOW - 400_000, status: 'failed' }),
    running({ subagentId: 'new-a', delegationId: 'del-3' }),
    running({ subagentId: 'new-b', delegationId: 'del-3' }),
    returned({ subagentId: 'new-c', delegationId: 'del-3', startedAt: NOW - 8000 }),
  ];
}

const rowIds = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll<HTMLElement>('[data-agent-pane-row]')).map((el) => el.dataset.agentPaneRow);
const earlierToggle = () => document.querySelector<HTMLButtonElement>('[data-agent-pane-earlier-toggle]');
const runGroups = () => Array.from(document.querySelectorAll<HTMLElement>('[data-agent-pane-run]'));

describe('the runs of a chat in the agent pane', () => {
  it('lists the latest run only, with the earlier ones behind a collapsed group', () => {
    render(threeRuns());
    expect(rowIds()).toEqual(['new-a', 'new-b', 'new-c']);

    const toggle = earlierToggle()!;
    expect(toggle.textContent?.replace(/\s+/g, ' ').trim()).toBe('Earlier in this chat (3)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(runGroups()).toHaveLength(0);
    // The group is the last thing in the list.
    const list = document.querySelector('[data-agent-pane-list]')!;
    expect(list.lastElementChild).toBe(document.querySelector('[data-agent-pane-earlier]'));
  });

  it('has no earlier group in a chat with one run', () => {
    render([running(), returned()]);
    expect(earlierToggle()).toBeNull();
  });

  it('counts and draws the latest run only in the header, and pulses for any running worker', () => {
    const view = render(threeRuns());
    expect(summary()).toBe('2 working · 1 returned');
    expect(tick().getAttribute('aria-label')).toBe('Agent pane: 2 working · 1 returned');
    expect(document.querySelectorAll('[data-agent-pane-logos] [data-model-logo]')).toHaveLength(3);
    expect(document.querySelector('[data-agent-pane-more]')).toBeNull();

    // The latest run finishes: it stays the one on show.
    const done = { status: 'completed', live: false, durationSeconds: 5 } as const;
    view.setItems(threeRuns().map((item) => ({ ...item, ...(item.delegationId === 'del-3' ? done : {}) })));
    expect(summary()).toBe('3 agents returned');
    expect(rowIds()).toEqual(['new-a', 'new-b', 'new-c']);
    expect(earlierToggle()!.textContent).toContain('(3)');

    // A worker of an older run still running keeps its run on show and the tick pulsing.
    view.setItems(
      threeRuns().map((item) => ({
        ...item,
        ...(item.delegationId === 'del-3' ? done : {}),
        ...(item.subagentId === 'old-a' ? { status: 'running' as const, live: true } : {}),
      })),
    );
    expect(rowIds()).toEqual(['old-a', 'old-b', 'new-a', 'new-b', 'new-c']);
    expect(summary()).toBe('1 working · 4 returned');
    expect(earlierToggle()!.textContent).toContain('(1)');
    click(tick());
    expect(pulse()).not.toBeNull();
  });

  it('opens the group on its runs, each under its own header, the most recent first', () => {
    render(threeRuns());
    const toggle = earlierToggle()!;
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).not.toBeNull();

    const groups = runGroups();
    expect(groups.map((group) => group.getAttribute('role'))).toEqual(['group', 'group']);
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual([
      'Run 2: 1 agent failed',
      'Run 1: 2 agents returned',
    ]);
    expect(
      groups.map((group) =>
        group.querySelector('[data-agent-pane-run-head]')!.textContent!.replace(/\s+/g, ' ').trim(),
      ),
    ).toEqual(['Run 2 1 agent failed', 'Run 1 2 agents returned']);
    expect(groups.map((group) => rowIds(group))).toEqual([['mid-a'], ['old-a', 'old-b']]);
    // The latest run is still first, above the group.
    expect(rowIds()).toEqual(['new-a', 'new-b', 'new-c', 'mid-a', 'old-a', 'old-b']);

    click(toggle);
    expect(runGroups()).toHaveLength(0);
  });

  it('keeps an earlier worker reachable: a click inspects it and a right-click offers its menu', () => {
    const onCompare = vi.fn();
    const view = render(threeRuns(), { onCompare });
    click(earlierToggle()!);

    click(row('old-b'));
    expect(subagentInspection.inspectedId).toBe('old-b');
    expect(view.onInspect).toHaveBeenLastCalledWith('old-b');
    expect(row('old-b').getAttribute('aria-pressed')).toBe('true');

    rightClick(row('old-b'));
    expect(menuLabels()).toEqual(['Open stream', 'Compare…', 'Copy output']);
    // Compared with the other worker of its own run.
    chooseMenuItem('compare');
    expect(onCompare).toHaveBeenLastCalledWith('old-b', 'old-a');

    // A run of one is compared with a worker of the chat.
    rightClick(row('mid-a'));
    chooseMenuItem('compare');
    expect(onCompare).toHaveBeenLastCalledWith('mid-a', 'new-a');
  });

  it('opens Compare on the latest run, and on the latest earlier worker beside a run of one', () => {
    const onCompare = vi.fn();
    const view = render(threeRuns(), { onCompare });
    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-compare]')!);
    expect(onCompare).toHaveBeenLastCalledWith('new-a', 'new-b');

    view.setItems(threeRuns().filter((item) => !['new-b', 'new-c'].includes(item.subagentId)));
    expect(rowIds()).toEqual(['new-a']);
    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-compare]')!);
    expect(onCompare).toHaveBeenLastCalledWith('new-a', 'mid-a');
  });

  it('opens the group for a worker of an earlier run inspected from elsewhere', () => {
    render(threeRuns());
    click(tick());
    expect(runGroups()).toHaveLength(0);

    subagentInspection.toggle('old-a');
    flushSync();
    expect(tucked()).toBe(false);
    expect(earlierToggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(row('old-a').getAttribute('aria-pressed')).toBe('true');

    // The user may close it again; another earlier worker opens it once more.
    click(earlierToggle()!);
    expect(runGroups()).toHaveLength(0);
    subagentInspection.toggle('mid-a');
    flushSync();
    expect(row('mid-a').getAttribute('aria-pressed')).toBe('true');

    // A worker of the latest run leaves the group as it is.
    click(earlierToggle()!);
    subagentInspection.toggle('new-a');
    flushSync();
    expect(earlierToggle()!.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens the group when the inspected worker becomes part of an earlier run', () => {
    const first = [returned({ subagentId: 'old-a', startedAt: NOW - 900_000 })];
    const view = render(first);
    subagentInspection.toggle('old-a');
    flushSync();
    expect(earlierToggle()).toBeNull();

    view.setItems([...first, running({ subagentId: 'new-a', delegationId: 'del-2' })]);
    expect(earlierToggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(row('old-a').getAttribute('aria-pressed')).toBe('true');
  });

  it('follows the turns the chat anchors the pills to, when the host passes them', () => {
    const items = [
      returned({ subagentId: 'old-a', delegationId: 'del-1', startedAt: NOW - 900_000 }),
      // Two delegations of one turn are one run.
      running({ subagentId: 'new-a', delegationId: 'del-2' }),
      running({ subagentId: 'new-b', delegationId: 'del-3' }),
    ];
    const [first, second, third] = groupSubagentBatches(items);
    render(items, {
      anchored: { byTurnId: new Map([['turn-1', [first]], ['turn-2', [second, third]]]), unanchored: [] },
    });
    expect(rowIds()).toEqual(['new-a', 'new-b']);
    expect(earlierToggle()!.textContent).toContain('(1)');
  });
});

describe('the height of the agent pane', () => {
  const HEIGHT_KEY = 'iris.agentPaneHeight';
  const handle = () => document.querySelector<HTMLElement>('[data-agent-pane-resize]')!;
  const glow = () => document.querySelector<HTMLElement>('[data-agent-pane-glow]')!;
  const height = () => glow().style.getPropertyValue('--agent-pane-height');
  const sized = () => glow().classList.contains('iris-agent-pane-sized');

  /** Gives the stage and the pane the sizes jsdom does not lay out. */
  function measureAs(stage: number, paneHeight: number) {
    Object.defineProperty(layer(), 'clientHeight', { configurable: true, value: stage });
    glow().getBoundingClientRect = () => ({ height: paneHeight }) as DOMRect;
  }

  function pointer(type: string, clientY: number) {
    handle().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY }));
    flushSync();
  }

  function key(name: string) {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
    handle().dispatchEvent(event);
    flushSync();
    return event;
  }

  it('fits its rows until a height is set, with a handle that says what it is', () => {
    render([running(), returned()]);
    expect(sized()).toBe(false);
    expect(height()).toBe('');

    const grip = handle();
    expect(island().contains(grip)).toBe(true);
    expect(grip.getAttribute('role')).toBe('separator');
    expect(grip.getAttribute('aria-orientation')).toBe('horizontal');
    expect(grip.getAttribute('aria-label')).toBe('Resize the agent pane');
    expect(grip.getAttribute('aria-controls')).toBe(document.querySelector('[data-agent-pane-list]')!.id);
    expect(grip.getAttribute('aria-valuetext')).toBe('Fits its rows');
    expect(grip.tabIndex).toBe(0);
  });

  it('follows a drag of the handle and keeps the height when it is let go', () => {
    render([running(), returned()]);
    measureAs(628, 200);

    pointer('pointerdown', 400);
    // A press alone sets nothing.
    expect(sized()).toBe(false);

    // The pane is centred: its bottom edge follows the pointer when the height grows twice as far.
    pointer('pointermove', 440);
    expect(height()).toBe('280px');
    expect(sized()).toBe(true);
    expect(localStorage.getItem(HEIGHT_KEY)).toBeNull();

    pointer('pointermove', 370);
    expect(height()).toBe('140px');
    pointer('pointerup', 370);
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('140');
    expect(handle().getAttribute('aria-valuenow')).toBe('140');
    expect(handle().getAttribute('aria-valuetext')).toBe('140 pixels tall');

    // Movement after the pointer is up changes nothing.
    pointer('pointermove', 600);
    expect(height()).toBe('140px');
  });

  it('keeps a dragged height between its least and the stage', () => {
    render([running(), returned()]);
    measureAs(628, 200);

    pointer('pointerdown', 400);
    pointer('pointermove', 100);
    expect(height()).toBe('120px');
    pointer('pointermove', 2000);
    // The stage, less the margin above and below the pane.
    expect(height()).toBe('600px');
    pointer('pointerup', 2000);
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('600');
    expect(handle().getAttribute('aria-valuemin')).toBe('120');
    expect(handle().getAttribute('aria-valuemax')).toBe('600');
  });

  it('ignores a press of another mouse button', () => {
    render([running(), returned()]);
    measureAs(628, 200);
    handle().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2, clientY: 400 }));
    pointer('pointermove', 460);
    expect(sized()).toBe(false);
  });

  it('resizes from the keyboard: arrows step, Home and End go to the limits, Enter fits the rows', () => {
    render([running(), returned()]);
    measureAs(628, 200);

    expect(key('ArrowDown').defaultPrevented).toBe(true);
    expect(height()).toBe('224px');
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('224');
    key('ArrowUp');
    key('ArrowUp');
    expect(height()).toBe('176px');

    key('Home');
    expect(height()).toBe('120px');
    key('ArrowUp');
    expect(height()).toBe('120px');
    key('End');
    expect(height()).toBe('600px');
    key('ArrowDown');
    expect(height()).toBe('600px');

    expect(key('Enter').defaultPrevented).toBe(true);
    expect(sized()).toBe(false);
    expect(localStorage.getItem(HEIGHT_KEY)).toBeNull();

    // Keys that are not the handle's are left alone.
    expect(key('Tab').defaultPrevented).toBe(false);
    expect(sized()).toBe(false);
  });

  it('returns to fitting its rows on a double-click of the handle', () => {
    render([running(), returned()]);
    measureAs(628, 200);
    key('ArrowDown');
    expect(sized()).toBe(true);

    handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    flushSync();
    expect(sized()).toBe(false);
    expect(height()).toBe('');
    expect(localStorage.getItem(HEIGHT_KEY)).toBeNull();
    expect(handle().getAttribute('aria-valuetext')).toBe('Fits its rows');
  });

  it('remembers the height for the next chat, and ignores a stored value that is not one', () => {
    localStorage.setItem(HEIGHT_KEY, '260');
    render([running(), returned()]);
    expect(height()).toBe('260px');
    expect(sized()).toBe(true);

    for (const component of mounted) unmount(component);
    mounted = [];
    document.body.innerHTML = '';

    localStorage.setItem(HEIGHT_KEY, 'tall');
    render([running(), returned()]);
    expect(sized()).toBe(false);
  });

  it('resizes from the height on screen when the stored one is taller than the stage', () => {
    // Kept from a taller window: the stage caps what is shown at 400px.
    localStorage.setItem(HEIGHT_KEY, '600');
    render([running(), returned()]);
    measureAs(428, 400);

    key('ArrowUp');
    expect(height()).toBe('376px');

    for (const component of mounted) unmount(component);
    mounted = [];
    document.body.innerHTML = '';

    localStorage.setItem(HEIGHT_KEY, '600');
    render([running(), returned()]);
    measureAs(428, 400);
    pointer('pointerdown', 400);
    pointer('pointermove', 390);
    expect(height()).toBe('380px');
    pointer('pointerup', 390);
    expect(localStorage.getItem(HEIGHT_KEY)).toBe('380');
  });

  it('applies the height to the open list only: a collapsed or tucked pane keeps its own size', () => {
    localStorage.setItem(HEIGHT_KEY, '260');
    render([running(), returned()]);

    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-collapse]')!);
    expect(sized()).toBe(false);
    expect(height()).toBe('');
    expect(document.querySelector('[data-agent-pane-resize]')).toBeNull();

    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-collapse]')!);
    expect(height()).toBe('260px');

    // Tucked, the handle is out of reach with the rest of the pane, and the height stands.
    click(tick());
    expect(inert()).toBe(true);
    expect(island().contains(handle())).toBe(true);
    click(tick());
    expect(height()).toBe('260px');
  });
});
