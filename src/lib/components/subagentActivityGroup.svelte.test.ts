// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { SUBAGENT_NEEDS_SESSION_CONNECTION } from '../contextMenus/subagents';
import { chooseMenuItem, menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { secondTick } from '../secondTick.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentState } from '../subagents';
import SubagentActivityGroup from './SubagentActivityGroup.svelte';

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
    lastToolPreview: 'src-tauri/src/session_link.rs',
    ...overrides,
  });

const returned = (overrides: Partial<SubagentState> = {}) =>
  worker({
    subagentId: 'sub-b',
    goal: 'Check test coverage',
    model: 'openai/gpt-5.4',
    status: 'completed',
    live: false,
    acceptingSteer: false,
    summary: 'Coverage looks solid across 14 suites.',
    durationSeconds: 12,
    startedAt: NOW - 15000,
    endedAt: NOW - 3000,
    updatedAt: NOW - 3000,
    ...overrides,
  });

function render(
  items: SubagentState[],
  props: Partial<{
    supported: boolean;
    onInspect: (id: string | null) => void;
    onCompare: (leftId?: string, rightId?: string) => void;
  }> = {},
) {
  const roster: SessionSubagentRoster = { supported: props.supported ?? true, items };
  const onInspect = props.onInspect ?? vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(SubagentActivityGroup, {
      target,
      props: { roster, onInspect, onCompare: props.onCompare },
    }),
  );
  flushSync();
  return { target, onInspect };
}

const pill = (id: string, root: ParentNode = document) =>
  root.querySelector<HTMLButtonElement>(`[data-subagent-pill="${id}"]`)!;

const text = (el: Element, selector: string) =>
  el.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;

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
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('SubagentActivityGroup', () => {
  it('renders one pill per worker, not a boxed summary behind a toggle', () => {
    render([running(), returned()]);

    expect(document.querySelectorAll('[data-subagent-pill]')).toHaveLength(2);
    expect(document.querySelector('[data-subagent-batch]')).toBeNull();
    expect(document.querySelector('[aria-expanded]')).toBeNull();
    const all = document.body.textContent ?? '';
    expect(all).not.toMatch(/\bworkers?\b/);
    expect(all).not.toContain('Show');
    expect(all).not.toContain('Hide');
  });

  it('shows a running worker with its model, an orbiting logo, a live verb and a live timer', () => {
    render([running()]);
    const el = pill('sub-a');

    expect(el.getAttribute('data-subagent-state')).toBe('working');
    expect(text(el, '[data-subagent-model]')).toBe('Opus 5.5');
    expect(el.querySelector('[data-model-logo]')?.getAttribute('data-working')).toBe('true');
    expect(el.querySelector('[data-model-tint]')?.getAttribute('data-model-tint')).toBe('claude');
    expect(el.style.getPropertyValue('--model-tint-bg')).toBe('var(--model-tint-claude-bg)');
    expect(text(el, '[data-subagent-verb]')).toBe('· read_file: src-tauri/src/session_link.rs');
    expect(text(el, '[data-subagent-elapsed]')).toBe('8s');
    expect(el.querySelector('[data-subagent-dot]')).toBeNull();

    vi.advanceTimersByTime(3000);
    flushSync();
    expect(text(el, '[data-subagent-elapsed]')).toBe('11s');
  });

  it('shows a returned worker with a completion dot, its final duration and a still logo', () => {
    render([returned()]);
    const el = pill('sub-b');

    expect(el.getAttribute('data-subagent-state')).toBe('returned');
    expect(text(el, '[data-subagent-model]')).toBe('GPT-5.4');
    expect(el.querySelector('[data-model-logo]')?.getAttribute('data-working')).toBe('false');
    expect(el.querySelector('[data-subagent-dot]')?.getAttribute('data-subagent-dot')).toBe('returned');
    expect(el.querySelector('[data-subagent-verb]')).toBeNull();
    expect(text(el, '[data-subagent-elapsed]')).toBe('12s');

    vi.advanceTimersByTime(5000);
    flushSync();
    expect(text(el, '[data-subagent-elapsed]')).toBe('12s');
  });

  it('runs the clock only while a worker is running', () => {
    render([returned()]);
    expect(secondTick.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    render([running()]);
    render([running({ subagentId: 'sub-c' })]);
    expect(secondTick.running).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    for (const component of mounted) unmount(component);
    mounted = [];
    expect(secondTick.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps prompt boilerplate and markdown out of the verb and the tooltip', () => {
    render([
      running({
        goal: 'Subagent: CONTEXT: #88 **Audit** the reconnect logic',
        lastTool: undefined,
        lastToolPreview: undefined,
        lastThinking: '**Weighing** the `metered` pricing point…',
      }),
    ]);
    const el = pill('sub-a');

    expect(text(el, '[data-subagent-verb]')).toBe('· Weighing the metered pricing point…');
    expect(el.title).toBe('#88 Audit the reconnect logic\nWeighing the metered pricing point…');
    expect(el.getAttribute('aria-label')).toBe(
      'Opus 5.5, Working 8s: #88 Audit the reconnect logic',
    );
    expect(el.outerHTML).not.toContain('**');
    expect(el.outerHTML).not.toContain('Subagent:');
    expect(el.outerHTML).not.toContain('CONTEXT');
  });

  it('selects a worker on click and marks it with the active ring', () => {
    const { onInspect } = render([running(), returned()]);

    pill('sub-b').click();
    flushSync();

    expect(onInspect).toHaveBeenLastCalledWith('sub-b');
    expect(subagentInspection.inspectedId).toBe('sub-b');
    const selected = pill('sub-b');
    expect(selected.classList.contains('iris-subagent-pill-inspected')).toBe(true);
    expect(selected.getAttribute('aria-pressed')).toBe('true');
    expect(selected.getAttribute('data-inspected')).toBe('true');
    expect(pill('sub-a').classList.contains('iris-subagent-pill-inspected')).toBe(false);
    expect(pill('sub-a').getAttribute('aria-pressed')).toBe('false');
  });

  it('clears the selection when the inspected pill is clicked again', () => {
    const { onInspect } = render([running(), returned()]);

    pill('sub-a').click();
    flushSync();
    pill('sub-a').click();
    flushSync();

    expect(onInspect).toHaveBeenNthCalledWith(1, 'sub-a');
    expect(onInspect).toHaveBeenNthCalledWith(2, null);
    expect(subagentInspection.inspectedId).toBeNull();
    expect(document.querySelector('.iris-subagent-pill-inspected')).toBeNull();
  });

  it('swaps straight to another worker without clearing first', () => {
    const { onInspect } = render([running(), returned()]);

    pill('sub-a').click();
    flushSync();
    pill('sub-b').click();
    flushSync();

    expect(onInspect).toHaveBeenCalledTimes(2);
    expect(onInspect).toHaveBeenLastCalledWith('sub-b');
    expect(document.querySelectorAll('.iris-subagent-pill-inspected')).toHaveLength(1);
    expect(pill('sub-b').getAttribute('data-inspected')).toBe('true');
    expect(pill('sub-a').getAttribute('data-inspected')).toBe('false');
  });

  it('follows the shared inspection state across groups and when another surface changes it', () => {
    const first = render([running()]);
    const second = render([returned()]);

    subagentInspection.select('sub-b');
    flushSync();
    expect(pill('sub-b', second.target).getAttribute('data-inspected')).toBe('true');

    pill('sub-a', first.target).click();
    flushSync();
    expect(pill('sub-a', first.target).getAttribute('data-inspected')).toBe('true');
    expect(pill('sub-b', second.target).getAttribute('data-inspected')).toBe('false');

    subagentInspection.clear();
    flushSync();
    expect(document.querySelector('.iris-subagent-pill-inspected')).toBeNull();
  });

  it('marks failed, approval-blocked and stopped workers without an orbit', () => {
    render([
      worker({ subagentId: 'sub-failed', status: 'failed', live: false, summary: 'Timed out' }),
      worker({
        subagentId: 'sub-blocked',
        status: 'failed',
        live: false,
        summary: 'BLOCKED: no approval channel',
      }),
      worker({ subagentId: 'sub-stopped', status: 'interrupted', live: false }),
    ]);

    expect(pill('sub-failed').querySelector('[data-subagent-dot]')?.getAttribute('data-subagent-dot')).toBe('failed');
    expect(pill('sub-failed').textContent).toContain('Failed');
    expect(pill('sub-blocked').textContent).toContain('Needs approval');
    expect(pill('sub-blocked').title).toContain('Blocked on approval');
    expect(pill('sub-stopped').querySelector('[data-subagent-dot]')?.getAttribute('data-subagent-dot')).toBe('stopped');
    expect(pill('sub-stopped').textContent).toContain('Stopped');
    expect(document.querySelector('[data-working="true"]')).toBeNull();
    // A worker with no model reported still gets a named pill, in the accent tint.
    expect(text(pill('sub-failed'), '[data-subagent-model]')).toBe('Sub-agent');
    expect(pill('sub-failed').querySelector('[data-model-tint]')?.getAttribute('data-model-tint')).toBe('accent');
  });

  it('keeps the read-only note for hosts without the native session connection', () => {
    render([returned()], { supported: false });
    expect(text(document.body, '[data-subagent-legacy-note]')).toContain('Read-only over legacy HTTP API');

    document.body.innerHTML = '';
    render([returned()]);
    expect(document.querySelector('[data-subagent-legacy-note]')).toBeNull();
  });

  it('offers Compare for two or more workers', () => {
    const onCompare = vi.fn();
    render([running(), returned()], { onCompare });

    document.querySelector<HTMLButtonElement>('[data-compare-subagents]')!.click();
    expect(onCompare).toHaveBeenCalledWith('sub-a', 'sub-b');

    document.body.innerHTML = '';
    render([running()], { onCompare });
    expect(document.querySelector('[data-compare-subagents]')).toBeNull();
  });
});

describe('right-click on a sub-agent pill', () => {
  it('offers a running worker its stream, Steer, Compare, its output and Stop', () => {
    render([running(), returned()], { onCompare: vi.fn() });
    const event = rightClick(pill('sub-a'));
    expect(event.defaultPrevented).toBe(true);
    expect(shownMenu()!.getAttribute('aria-label')).toMatch(/^Sub-agent /);
    expect(menuLabels()).toEqual(['Open stream', 'Steer…', 'Compare…', 'Copy output', '—', 'Stop']);
    expect(menuItemById('stop')!.classList.contains('iris-context-danger')).toBe(true);
    expect(menuItemById('stop')!.disabled).toBe(false);
    // It has returned nothing yet.
    expect(menuItemById('copy-output')!.disabled).toBe(true);
  });

  it('hides Steer and Stop on a worker that has finished, and copies what it returned', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render([running(), returned()], { onCompare: vi.fn() });
    rightClick(pill('sub-b'));
    expect(menuLabels()).toEqual(['Open stream', 'Compare…', 'Copy output']);
    chooseMenuItem('copy-output');
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Coverage looks solid across 14 suites.');
  });

  it('shows Steer and Stop off, with the reason, on a host without the session connection', () => {
    const { onInspect } = render([running()], { supported: false });
    rightClick(pill('sub-a'));
    expect(menuLabels()).toEqual(['Open stream', 'Steer…', 'Copy output', '—', 'Stop']);
    for (const id of ['steer', 'stop']) {
      expect(menuItemById(id)!.disabled).toBe(true);
      expect(menuItemById(id)!.title).toBe(SUBAGENT_NEEDS_SESSION_CONNECTION);
    }
    menuItemById('stop')!.click();
    flushSync();
    expect(onInspect).not.toHaveBeenCalled();
    expect(subagentInspection.command).toBeNull();
  });

  it('opens the stream of the worker', () => {
    const { onInspect } = render([running(), returned()]);
    rightClick(pill('sub-b'));
    chooseMenuItem('open-stream');
    expect(subagentInspection.inspectedId).toBe('sub-b');
    expect(onInspect).toHaveBeenCalledExactlyOnceWith('sub-b');
  });

  it('hands Steer and Stop to the worker view, which runs them', () => {
    const { onInspect } = render([running(), returned()]);
    rightClick(pill('sub-a'));
    chooseMenuItem('steer');
    expect(onInspect).toHaveBeenLastCalledWith('sub-a');
    expect(subagentInspection.inspectedId).toBe('sub-a');
    expect(subagentInspection.command).toEqual({ subagentId: 'sub-a', kind: 'steer' });

    rightClick(pill('sub-a'));
    chooseMenuItem('stop');
    expect(subagentInspection.command).toEqual({ subagentId: 'sub-a', kind: 'stop' });
    // Asked once, it is not run a second time.
    expect(subagentInspection.takeCommand('sub-a')).toBe('stop');
    expect(subagentInspection.takeCommand('sub-a')).toBeNull();
  });

  it('compares the worker with the next one', () => {
    const onCompare = vi.fn();
    render([running(), returned()], { onCompare });
    rightClick(pill('sub-b'));
    chooseMenuItem('compare');
    expect(onCompare).toHaveBeenCalledExactlyOnceWith('sub-b', 'sub-a');
  });

  it('has no Compare for a lone worker or without a compare view', () => {
    render([running()], { onCompare: vi.fn() });
    rightClick(pill('sub-a'));
    expect(menuItemById('compare')).toBeNull();
  });
});
