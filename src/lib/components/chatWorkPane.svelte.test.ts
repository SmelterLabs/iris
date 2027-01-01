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
import ChatWorkPane from './ChatWorkPane.svelte';
import paneSource from './WorkingPane.svelte?raw';
import rowSource from './SubagentRow.svelte?raw';
import taskSource from './BackgroundTaskRow.svelte?raw';

const NOW = 1_800_000_000_000;

let mounted: Record<string, unknown>[] = [];

/** The component's stylesheet. */
const styleOf = (source: string) => source.slice(source.indexOf('<style>')).replace(/\r\n/g, '\n');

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
  onCompare?: (subagentId?: string) => void;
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
  mounted.push(mount(ChatWorkPane, { target, props }));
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
const tuckBtn = () => document.querySelector<HTMLButtonElement>('[data-agent-pane-tuck]')!;
const handle = () => document.querySelector<HTMLButtonElement>('[data-agent-pane-handle]');
const island = () => document.querySelector<HTMLElement>('[data-agent-pane-island]')!;
/** Whether the pane's body is out of reach of the pointer and the keyboard. */
const inert = () => island().inert === true || island().hasAttribute('inert');
const spinner = () => document.querySelector('[data-agent-pane-spinner]');
const handleCount = () => document.querySelector('[data-agent-pane-count]')?.textContent?.trim();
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

describe('ChatWorkPane', () => {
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
    expect(handle()).toBeNull();
    expect(tuckBtn().getAttribute('aria-expanded')).toBe('true');
    expect(inert()).toBe(false);
    expect(row('sub-a')).not.toBeNull();
  });

  it('waits tucked at the edge in a compact window and comes out only when asked', () => {
    const resize = (width: number) => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      window.dispatchEvent(new Event('resize'));
      flushSync();
    };
    resize(390);
    try {
      const view = render([]);
      view.setItems([running()]);

      expect(tucked()).toBe(true);
      expect(inert()).toBe(true);
      expect(handle()?.textContent?.trim()).toBe('1');

      handle()!.click();
      flushSync();
      expect(tucked()).toBe(false);
      expect(row('sub-a')).not.toBeNull();

      tuckBtn().click();
      flushSync();
      expect(tucked()).toBe(true);
      // Tucking on a phone is not a dismissal: a wide window still shows the run.
      resize(1024);
      expect(tucked()).toBe(false);
    } finally {
      resize(1024);
    }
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
    click(tuckBtn());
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
    click(tuckBtn());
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

  it('tucks away from the header button and pulls back out from the edge handle', () => {
    render([running(), returned()]);
    // Nothing protrudes off the left edge while the drawer is open.
    expect(handle()).toBeNull();
    expect(tuckBtn().getAttribute('aria-controls')).toBe(island().id);
    expect(tuckBtn().getAttribute('aria-expanded')).toBe('true');
    expect(tuckBtn().title).toBe('Tuck the agent pane away');

    click(tuckBtn());
    expect(tucked()).toBe(true);
    expect(pane()!.classList.contains('iris-agent-pane-tucked')).toBe(true);
    const chip = handle()!;
    expect(chip).not.toBeNull();
    expect(chip.getAttribute('aria-label')).toBe('Agent pane: 1 working · 1 returned');
    expect(chip.getAttribute('aria-controls')).toBe(island().id);
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    // Nothing in a tucked pane can be reached or clicked; the handle still can.
    expect(inert()).toBe(true);
    expect(island().contains(chip)).toBe(false);

    click(chip);
    expect(tucked()).toBe(false);
    expect(handle()).toBeNull();
    expect(tuckBtn().getAttribute('aria-expanded')).toBe('true');
    expect(inert()).toBe(false);
  });

  it('exposes real keyboard-reachable buttons for tucking and pulling back out', () => {
    render([running()]);
    expect(tuckBtn().tagName).toBe('BUTTON');
    expect(tuckBtn().getAttribute('type')).toBe('button');
    expect(tuckBtn().tabIndex).toBe(0);

    click(tuckBtn());
    const chip = handle()!;
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.getAttribute('type')).toBe('button');
    expect(chip.tabIndex).toBe(0);
  });

  it('shows a spinner and active count on the tucked handle while working, and a quiet chevron when idle', () => {
    const view = render([running(), returned()]);
    // Open: no tucked handle or micro spinner.
    expect(handle()).toBeNull();
    expect(spinner()).toBeNull();

    click(tuckBtn());
    expect(spinner()).not.toBeNull();
    expect(handleCount()).toBe('1');
    expect(handle()!.classList.contains('iris-agent-pane-handle-working')).toBe(true);

    // The work finishes while the pane is tucked: switches to idle pull-out chevron.
    view.setItems([
      running({ status: 'completed', live: false, durationSeconds: 9 }),
      returned(),
    ]);
    expect(tucked()).toBe(true);
    expect(spinner()).toBeNull();
    expect(handleCount()).toBeUndefined();
    expect(handle()!.classList.contains('iris-agent-pane-handle-idle')).toBe(true);
  });

  it('stays tucked when more work starts while it is working, and slides out for new work after a pause', () => {
    const view = render([running()]);
    click(tuckBtn());
    expect(tucked()).toBe(true);

    // A second worker joins the batch already running: the user's choice stands and the count updates.
    view.setItems([running(), running({ subagentId: 'sub-c' })]);
    expect(tucked()).toBe(true);
    expect(handleCount()).toBe('2');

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

  it('offers Compare from two sub-agents up and opens it on the current run', () => {
    const onCompare = vi.fn();
    const view = render([running()], { onCompare });
    expect(document.querySelector('[data-agent-pane-compare]')).toBeNull();

    view.setItems([running(), returned(), running({ subagentId: 'sub-c' })]);
    const compare = document.querySelector<HTMLButtonElement>('[data-agent-pane-compare]')!;
    expect(compare.textContent?.trim()).toBe('Compare');

    click(compare);
    expect(onCompare).toHaveBeenCalledExactlyOnceWith();
    // Compare is not the header's collapse control.
    expect(document.querySelector('[data-agent-pane-list]')).not.toBeNull();
  });

  it('has no Compare without a host that can open it', () => {
    render([running(), returned()]);
    expect(document.querySelector('[data-agent-pane-compare]')).toBeNull();
  });

  it('draws each sub-agent as a row: logo, task first with elapsed time, then model and status line', () => {
    render([running(), returned()]);

    const live = row('sub-a');
    expect(live.dataset.subagentState).toBe('working');
    expect(live.querySelector('[data-model-logo]')?.getAttribute('data-working')).toBe('true');
    expect(live.querySelector('[data-subagent-task]')?.textContent).toBe('Audit transport reconnect logic');
    expect(live.querySelector('[data-subagent-model]')?.textContent).toBe('Opus 5.5');
    expect(live.querySelector('[data-subagent-elapsed]')?.textContent).toBe('8s');
    expect(live.querySelector('[data-subagent-line]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Opus 5.5 · Reading transport.ts',
    );

    const done = row('sub-b');
    expect(done.dataset.subagentState).toBe('returned');
    expect(done.querySelector('[data-model-logo]')?.getAttribute('data-working')).toBe('false');
    expect(done.querySelector('[data-subagent-task]')?.textContent).toBe('#88 Check test coverage');
    expect(done.querySelector('[data-subagent-model]')?.textContent).toBe('Gemini 4 Neon');
    expect(done.querySelector('[data-subagent-elapsed]')?.textContent).toBe('12s');
    expect(done.querySelector('[data-subagent-line]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Gemini 4 Neon · Returned · 3 steps',
    );
    // The task, without the prompt's labels or markdown, is the row's tooltip and name.
    expect(done.title).toContain('#88 Check test coverage');
    expect(done.title).not.toContain('**');
    expect(done.getAttribute('aria-label')).toContain('#88 Check test coverage');
  });

  it('tells two workers on one model apart in the panel, and falls back to model name when no task is known', () => {
    render([
      returned({
        subagentId: 'sub-1',
        model: 'claude-fable-5-2',
        provider: 'anthropic',
        goal: 'Audit theme colors for contrast',
        toolCount: 2,
        durationSeconds: 18,
      }),
      returned({
        subagentId: 'sub-2',
        model: 'claude-fable-5-2',
        provider: 'anthropic',
        goal: 'Check for a white flash at start',
        toolCount: 2,
        durationSeconds: 11,
      }),
      returned({
        subagentId: 'sub-3',
        model: 'claude-fable-5-2',
        provider: 'anthropic',
        goal: 'Subagent: CONTEXT: #88',
        toolCount: 2,
        durationSeconds: 9,
      }),
    ]);

    expect(row('sub-1').querySelector('[data-subagent-task]')?.textContent).toBe(
      'Audit theme colors for contrast',
    );
    expect(row('sub-1').querySelector('[data-subagent-line]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Fable 5.2 · Returned · 2 steps',
    );
    expect(row('sub-2').querySelector('[data-subagent-task]')?.textContent).toBe(
      'Check for a white flash at start',
    );
    expect(row('sub-2').querySelector('[data-subagent-line]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Fable 5.2 · Returned · 2 steps',
    );

    const unknown = row('sub-3');
    expect(unknown.querySelector('[data-subagent-task]')).toBeNull();
    expect(unknown.querySelector('.iris-subagent-row-top [data-subagent-model]')?.textContent).toBe(
      'Fable 5.2',
    );
    expect(unknown.querySelector('[data-subagent-line]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Returned · 2 steps',
    );
  });

  it('keeps a running timer current without a timer of its own once nothing runs', () => {
    const view = render([running()]);
    expect(secondTick.running).toBe(true);
    vi.advanceTimersByTime(3000);
    flushSync();
    expect(row('sub-a').querySelector('[data-subagent-elapsed]')?.textContent).toBe('11s');

    // Tucked, no timer is on screen.
    click(tuckBtn());
    expect(secondTick.running).toBe(false);
    click(handle()!);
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
    click(tuckBtn());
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

});

describe('where the agent pane stands on the stage', () => {
  it('is docked flush to the right edge, tucked or out, with one transform for both moves', () => {
    const base = rule(paneSource, '.iris-agent-pane');
    expect(base).toMatch(/top:\s*50%;/);
    expect(base).toMatch(/right:\s*0;/);
    expect(base).not.toMatch(/top:\s*\d+px/);
    expect(base).toMatch(/--agent-pane-x:\s*0px;/);
    expect(base).toMatch(/transform:\s*translate\(var\(--agent-pane-x\), -50%\);/);

    // Left-only rounded corners and no right border along the docked edge.
    const islandRule = rule(paneSource, '.iris-agent-pane-island');
    expect(islandRule).toMatch(/border-radius:\s*10px 0 0 10px;/);
    expect(islandRule).toMatch(/border-right:\s*0;/);

    // Tucking slides the drawer cleanly past the right edge without changing vertical centring.
    const away = rule(paneSource, '.iris-agent-pane-tucked');
    expect(away).toMatch(/--agent-pane-x:\s*100%;/);
    expect(away).not.toMatch(/transform|top:/);

    // A pane that has just appeared slides in at the height it will rest at.
    const css = styleOf(paneSource);
    const entering = css.slice(css.indexOf('@starting-style'), css.indexOf('.iris-agent-pane-handle {'));
    expect(entering).toMatch(/\.iris-agent-pane \{\s*transform:\s*translate\(100%, -50%\);/);
  });

  it('slides without motion under prefers-reduced-motion', () => {
    const css = styleOf(paneSource);
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\.iris-agent-pane-layer,\s*\.iris-agent-pane,[^{]*\{\s*transition:\s*none;/);
    expect(reduced).toMatch(/\.iris-working-spinner-arc \{\s*animation:\s*none;/);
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
    expect(styleOf(paneSource)).toMatch(/\.iris-agent-pane-list > \*,[^{]*\{\s*flex:\s*none;/);
    // The resize handle lies over the list's padding and adds no height.
    expect(rule(paneSource, '.iris-agent-pane-resize')).toMatch(/position:\s*absolute;/);
    expect(rule(paneSource, '.iris-agent-pane-island')).toMatch(/position:\s*relative;/);

    // A height set by hand is still under the stage's cap, and hands the list the room.
    const sized = rule(paneSource, '.iris-agent-pane-sized');
    expect(sized).toMatch(/height:\s*var\(--agent-pane-height\);/);
    expect(sized).not.toMatch(/max-height/);
  });

  it('gives up the count line, then the logos, before Compare or the header icon buttons', () => {
    for (const fixed of ['.iris-agent-pane-logos', '.iris-agent-pane-compare', '.iris-agent-pane-chevron,\n    .iris-agent-pane-tuck']) {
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
  it('keeps rows unbolded and restricts semibold weight to the drawer heading only', () => {
    for (const source of [rowSource, taskSource]) {
      expect(styleOf(source)).not.toMatch(/font-weight:\s*(?:[5-9]00|bold)/);
    }
    for (const [source, selector] of [
      [paneSource, '.iris-agent-pane-head'],
      [paneSource, '.iris-agent-pane-count'],
      [rowSource, '.iris-subagent-row'],
      [taskSource, '.iris-task-row'],
    ]) {
      expect(rule(source, selector)).toMatch(/font-weight:\s*400;/);
    }
    expect(rule(paneSource, '.iris-agent-pane-heading')).toMatch(/font-weight:\s*600;/);
    expect(px(rule(taskSource, '.iris-task-row.compact'), 'padding-block')[0]).toBeLessThanOrEqual(2);
    expect(rule(taskSource, '.iris-task-row.compact')).toMatch(/background:\s*transparent;/);
    expect(px(rule(taskSource, '.iris-task-row'), 'gap')[0]).toBeLessThanOrEqual(1);
  });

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
    expect(Math.max(...px(base, 'padding'))).toBeLessThanOrEqual(6);
    expect(px(base, 'padding')[0]).toBeLessThanOrEqual(2);
    expect(px(base, 'gap')[0]).toBeLessThanOrEqual(5);
    expect(px(base, 'line-height')[0]).toBeLessThanOrEqual(1.2);
    // The status line needs no indent of its own to line up with the name.
    expect(rule(rowSource, '.iris-subagent-row-line')).not.toMatch(/padding-left/);
    expect(rule(rowSource, '.iris-subagent-row-body')).toMatch(/min-width:\s*0;/);
    expect(rule(rowSource, '.iris-subagent-row-name')).toMatch(/min-width:\s*0;/);
    expect(rule(rowSource, '.iris-subagent-row-name')).toMatch(/text-overflow:\s*ellipsis;/);
    expect(rule(rowSource, '.iris-subagent-row-meta')).toMatch(/flex:\s*none;/);
  });

  it('packs the list and the header tightly enough for four workers and more', () => {
    render(['a', 'b', 'c', 'd', 'e'].map((id) => running({ subagentId: `sub-${id}` })));
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(5);
    for (const logo of document.querySelectorAll<HTMLElement>('[data-agent-pane-logos] [data-model-logo]')) {
      expect(Number.parseFloat(logo.style.getPropertyValue('--model-logo-size'))).toBeLessThanOrEqual(14);
    }

    const list = rule(paneSource, '.iris-agent-pane-list');
    expect(px(list, 'gap')[0]).toBeLessThanOrEqual(1);
    expect(Math.max(...px(list, 'padding'))).toBeLessThanOrEqual(6);
    expect(Math.max(...px(rule(paneSource, '.iris-agent-pane-head'), 'padding'))).toBeLessThanOrEqual(7);
    expect(px(rule(paneSource, '.iris-agent-pane-island'), 'width')[0]).toBeLessThanOrEqual(300);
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

  it('offers Reply and hides Steer and Stop on a worker that has finished', () => {
    render([running(), returned()]);
    rightClick(row('sub-b'));
    expect(menuLabels()).toEqual(['Open stream', 'Reply…', 'Copy output']);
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

  it('opens the compare view on the worker', () => {
    const onCompare = vi.fn();
    render([running(), returned()], { onCompare });
    rightClick(row('sub-b'));
    chooseMenuItem('compare');
    expect(onCompare).toHaveBeenCalledExactlyOnceWith('sub-b');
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

  it('counts and draws the latest run only in the header, and counts any active worker on the tucked handle', () => {
    const view = render(threeRuns());
    expect(summary()).toBe('2 working · 1 returned');
    expect(document.querySelectorAll('[data-agent-pane-logos] [data-model-logo]')).toHaveLength(3);
    expect(document.querySelector('[data-agent-pane-more]')).toBeNull();

    // The latest run finishes: it stays the one on show.
    const done = { status: 'completed', live: false, durationSeconds: 5 } as const;
    view.setItems(threeRuns().map((item) => ({ ...item, ...(item.delegationId === 'del-3' ? done : {}) })));
    expect(summary()).toBe('3 agents returned');
    expect(rowIds()).toEqual(['new-a', 'new-b', 'new-c']);
    expect(earlierToggle()!.textContent).toContain('(3)');

    // A worker of an older run still running keeps its run on show and the tucked handle spinning with count 1.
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
    click(tuckBtn());
    expect(handle()!.getAttribute('aria-label')).toBe('Agent pane: 1 working · 4 returned');
    expect(spinner()).not.toBeNull();
    expect(handleCount()).toBe('1');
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
    expect(menuLabels()).toEqual(['Open stream', 'Reply…', 'Compare…', 'Copy output']);
    chooseMenuItem('compare');
    expect(onCompare).toHaveBeenLastCalledWith('old-b');
  });

  it('opens the group for a worker of an earlier run inspected from elsewhere', () => {
    render(threeRuns());
    click(tuckBtn());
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
    click(tuckBtn());
    expect(inert()).toBe(true);
    expect(island().contains(handle())).toBe(true);
    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-handle]')!);
    expect(height()).toBe('260px');
  });
});
