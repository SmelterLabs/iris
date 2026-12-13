// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { secondTick } from '../secondTick.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentApi, SubagentState } from '../subagents';
import SubagentActivityGroup from './SubagentActivityGroup.svelte';
import SubagentStage from './SubagentStage.svelte';

const NOW = 1_800_000_000_000;

let mounted: Record<string, unknown>[] = [];

function worker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-a',
    delegationId: 'del-1',
    depth: 0,
    goal: 'Audit transport reconnect logic',
    model: 'anthropic/claude-opus-5-5',
    provider: 'anthropic',
    status: 'running',
    live: true,
    acceptingSteer: true,
    toolCount: 1,
    lastTool: 'read_file',
    lastToolPreview: 'src/transport.ts',
    recentTools: [{ tool: 'read_file', preview: 'src/transport.ts', at: NOW - 2000 }],
    filesRead: [],
    filesWritten: [],
    startedAt: NOW - 8000,
    updatedAt: NOW,
    ...overrides,
  };
}

const returned = (overrides: Partial<SubagentState> = {}) =>
  worker({
    subagentId: 'sub-b',
    goal: 'Check test coverage',
    model: 'gemini-4-neon',
    provider: undefined,
    status: 'completed',
    live: false,
    acceptingSteer: false,
    toolCount: 1,
    lastTool: undefined,
    lastToolPreview: undefined,
    recentTools: [],
    summary: 'Coverage looks solid.',
    durationSeconds: 12,
    endedAt: NOW - 3000,
    ...overrides,
  });

function makeApi(overrides: Partial<SubagentApi> = {}): SubagentApi {
  return {
    getTail: vi.fn(async (_a, _s, subagentId) => ({
      subagentId,
      available: true,
      text: 'tail line 1\ntail line 2',
      truncated: false,
    })),
    getTranscript: vi.fn(async (_a, sessionId, subagentId) => ({
      sessionId,
      subagentId,
      childSessionId: `child-${subagentId}`,
      available: true,
      running: false,
      nextCursor: null,
      messages: [
        { id: 1, role: 'user', content: `Task for ${subagentId}`, timestamp: 100 },
        {
          id: 2,
          role: 'assistant',
          content: '',
          reasoning: 'Start with the transport module.',
          timestamp: 101,
          tool_calls: [
            { id: 'call-1', function: { name: 'read_file', arguments: '{"path":"src/transport.ts"}' } },
          ],
        },
        { id: 3, role: 'tool', tool_call_id: 'call-1', content: '{"output":"42 lines read"}', timestamp: 103 },
        { id: 4, role: 'assistant', content: `**Verdict** from ${subagentId}`, timestamp: 105 },
      ],
    })),
    steer: vi.fn(async (_a, _s, subagentId, text) => ({ status: 'queued', subagentId, text })),
    stop: vi.fn(async (_a, _s, subagentId) => ({ found: true, subagentId })),
    ...overrides,
  };
}

interface StageProps {
  roster: SessionSubagentRoster | null;
  agentId: string;
  sessionId: string;
  stageWidth: number;
  onCompare?: (leftId?: string, rightId?: string) => void;
  onRefresh?: () => void;
  api: SubagentApi;
}

/** Mounts the pills of a turn and, beside them, the two panes of the chat stage. */
function render(
  items: SubagentState[],
  extra: Partial<Omit<StageProps, 'roster'>> & { supported?: boolean } = {},
) {
  const { supported = true, ...rest } = extra;
  const api = rest.api ?? makeApi();
  const props = $state<StageProps>({
    roster: { supported, items },
    agentId: 'agent-alpha',
    sessionId: 'sess-1',
    stageWidth: 1400,
    ...rest,
    api,
  });
  const pillProps = $state({ roster: { supported, items } });
  for (const [component, componentProps] of [
    [SubagentActivityGroup, pillProps],
    [SubagentStage, props],
  ] as const) {
    const target = document.createElement('div');
    document.body.appendChild(target);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mounted.push(mount(component as any, { target, props: componentProps }));
  }
  flushSync();
  return {
    props,
    api: api as { [K in keyof SubagentApi]: ReturnType<typeof vi.fn> },
    setItems(next: SubagentState[]) {
      props.roster = { supported, items: next };
      pillProps.roster = { supported, items: next };
      flushSync();
    },
  };
}

const stream = () => document.querySelector<HTMLElement>('[data-stream-pane]')!;
/** Whether the pane is out of reach of the pointer and the keyboard. */
const inert = () => stream().inert === true || stream().hasAttribute('inert');
const isOpen = () => stream().dataset.open === 'true';
const shownWorker = () => stream().dataset.streamWorker;
const pill = (id: string) => document.querySelector<HTMLButtonElement>(`[data-subagent-pill="${id}"]`)!;
const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-agent-pane-row="${id}"]`)!;
const agentLayer = () => document.querySelector<HTMLElement>('[data-agent-pane-layer]')!;
const agentPane = () => document.querySelector<HTMLElement>('[data-agent-pane]')!;
const tick = () => document.querySelector<HTMLButtonElement>('[data-agent-pane-tick]')!;
const foot = () => document.querySelector<HTMLElement>('[data-stream-foot]');
const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
  stream().querySelector<T>(selector);

function click(el: HTMLElement) {
  el.click();
  flushSync();
}

/** Lets the reads a click started finish and be drawn. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  for (const component of mounted) unmount(component);
  mounted = [];
  document.body.innerHTML = '';
  subagentInspection.clear();
  vi.useRealTimers();
});

describe('SubagentStreamPane', () => {
  it('renders nothing while the chat has no sub-agents, and reads nothing while closed', () => {
    const view = render([]);
    expect(document.querySelector('[data-stream-pane]')).toBeNull();

    view.setItems([worker(), returned()]);
    expect(isOpen()).toBe(false);
    expect(inert()).toBe(true);
    expect(view.api.getTranscript).not.toHaveBeenCalled();
    expect(view.api.getTail).not.toHaveBeenCalled();
  });

  it('opens from a pill on that sub-agent, with its model, status and elapsed time', async () => {
    const view = render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();

    expect(isOpen()).toBe(true);
    expect(inert()).toBe(false);
    expect(shownWorker()).toBe('sub-a');
    expect(q('[data-stream-model]')?.textContent).toBe('Opus 5.5');
    expect(q('[data-stream-status]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Working · 8s');
    // The header's logo orbits while the worker runs.
    expect(stream().querySelector('header [data-working="true"]')).not.toBeNull();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(1);
    expect(view.api.getTranscript).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-a', 200, null);
    expect(q('[data-stream-task]')?.textContent).toContain('Task for sub-a');
    expect(q('[data-stream-reasoning]')?.textContent?.trim()).toBe('Start with the transport module.');
  });

  it('opens from a row of the agent pane, which glides left to stay beside it', async () => {
    render([worker(), returned()]);
    expect(agentLayer().style.getPropertyValue('--agent-pane-shift')).toBe('0px');

    click(row('sub-b'));
    await settle();
    expect(isOpen()).toBe(true);
    expect(shownWorker()).toBe('sub-b');
    expect(agentLayer().style.getPropertyValue('--agent-pane-shift')).toBe('392px');
    // The agent pane stays out and usable, and marks the inspected row.
    expect(agentPane().dataset.tucked).toBe('false');
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('true');
    expect(pill('sub-b').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows a returned sub-agent with its output as markdown and no footer', async () => {
    render([worker(), returned()]);
    click(pill('sub-b'));
    await settle();

    expect(q('[data-stream-status]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Returned · 12s');
    expect(stream().querySelector('header [data-working="true"]')).toBeNull();
    expect(q('[data-stream-output] strong')?.textContent).toBe('Verdict');
    expect(q('[data-stream-live]')).toBeNull();
    expect(foot()).toBeNull();
  });

  it('swaps straight to another sub-agent without closing', async () => {
    const view = render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();
    const pane = stream();

    click(row('sub-b'));
    expect(isOpen()).toBe(true);
    await settle();
    expect(stream()).toBe(pane);
    expect(shownWorker()).toBe('sub-b');
    expect(q('[data-stream-task]')?.textContent).toContain('Task for sub-b');
    expect(view.api.getTranscript).toHaveBeenLastCalledWith('agent-alpha', 'sess-1', 'sub-b', 200, null);
    expect(agentLayer().style.getPropertyValue('--agent-pane-shift')).toBe('392px');
  });

  it('closes on a second click of the same pill or row, and the agent pane glides back', async () => {
    render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();
    click(pill('sub-a'));
    expect(isOpen()).toBe(false);
    expect(inert()).toBe(true);
    expect(agentLayer().style.getPropertyValue('--agent-pane-shift')).toBe('0px');

    click(row('sub-a'));
    expect(isOpen()).toBe(true);
    click(row('sub-a'));
    expect(isOpen()).toBe(false);
    expect(subagentInspection.inspectedId).toBeNull();
  });

  it('closes from the close button and from Escape', async () => {
    render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-close]')!);
    expect(isOpen()).toBe(false);
    expect(subagentInspection.inspectedId).toBeNull();
    expect(pill('sub-a').getAttribute('aria-pressed')).toBe('false');
    expect(agentLayer().style.getPropertyValue('--agent-pane-shift')).toBe('0px');

    click(pill('sub-a'));
    stream().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(isOpen()).toBe(false);
  });

  it('tucks the agent pane on a narrow stage while open and restores it on close', async () => {
    const view = render([worker(), returned()], { stageWidth: 900 });
    expect(agentPane().dataset.tucked).toBe('false');

    click(pill('sub-a'));
    await settle();
    expect(isOpen()).toBe(true);
    expect(agentPane().dataset.tucked).toBe('true');

    // The tick still pulls the pane out to switch workers, and a swap leaves it there.
    click(tick());
    expect(agentPane().dataset.tucked).toBe('false');
    click(row('sub-b'));
    expect(shownWorker()).toBe('sub-b');
    expect(agentPane().dataset.tucked).toBe('false');
    click(tick());
    expect(agentPane().dataset.tucked).toBe('true');

    click(q<HTMLButtonElement>('[data-stream-close]')!);
    expect(agentPane().dataset.tucked).toBe('true');

    // Tucked by the stage alone, the pane comes back when the stream pane closes.
    click(tick());
    click(pill('sub-a'));
    expect(agentPane().dataset.tucked).toBe('true');
    click(pill('sub-a'));
    expect(agentPane().dataset.tucked).toBe('false');

    // A stage with room for both never tucks it.
    view.props.stageWidth = 1400;
    click(pill('sub-a'));
    expect(agentPane().dataset.tucked).toBe('false');
  });

  it('never grows wider than a very narrow stage', () => {
    render([worker()], { stageWidth: 360 });
    expect(stream().style.width).toBe('328px');
  });

  it('lists the tool calls in order and opens one to its arguments and output', async () => {
    render([worker(), returned()]);
    click(pill('sub-b'));
    await settle();

    const steps = [...stream().querySelectorAll<HTMLElement>('[data-stream-step]')];
    expect(steps).toHaveLength(1);
    expect(steps[0].dataset.stepState).toBe('done');
    expect(steps[0].querySelector('[data-step-check]')).not.toBeNull();
    expect(steps[0].querySelector('[data-step-duration]')?.textContent?.trim()).toBe('2.0s');
    expect(steps[0].querySelector('[data-stream-step-detail]')).toBeNull();

    const toggle = steps[0].querySelector<HTMLButtonElement>('[data-stream-step-toggle]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const detail = steps[0].querySelector('[data-stream-step-detail]')!;
    expect(detail.textContent).toContain('src/transport.ts');
    expect(detail.textContent).toContain('42 lines read');

    click(toggle);
    expect(steps[0].querySelector('[data-stream-step-detail]')).toBeNull();
  });

  it('shows a spinner on the step in flight and a live status pill while running', async () => {
    const api = makeApi({
      getTranscript: vi.fn(async (_a, sessionId, subagentId) => ({
        sessionId,
        subagentId,
        childSessionId: null,
        available: false,
        running: true,
        nextCursor: null,
        messages: [],
      })),
    });
    render([worker({ lastTool: 'terminal', lastToolPreview: 'pnpm test' })], { api });
    click(pill('sub-a'));
    await settle();

    const step = q('[data-stream-step]')!;
    expect(step.dataset.stepState).toBe('running');
    expect(step.querySelector('[data-step-spinner]')).not.toBeNull();
    expect(step.querySelector('[data-step-duration]')?.textContent?.trim()).toBe('now');
    expect(q('[data-stream-live]')?.textContent).toContain('terminal: pnpm test');
    expect(q('[data-stream-output]')).toBeNull();
    // The task falls back to the worker's goal when no transcript is stored.
    expect(q('[data-stream-task]')?.textContent).toContain('Audit transport reconnect logic');
  });

  it('pins Steer and Stop under a running sub-agent and sends both to the gateway', async () => {
    const onRefresh = vi.fn();
    const view = render([worker(), returned()], { onRefresh });
    click(pill('sub-a'));
    await settle();

    expect(foot()).not.toBeNull();
    const input = q<HTMLInputElement>('[data-stream-steer]')!;
    const send = q<HTMLButtonElement>('[data-stream-steer-send]')!;
    expect(send.disabled).toBe(true);
    input.value = 'Check the retry cap too';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(send.disabled).toBe(false);
    click(send);
    await settle();
    expect(view.api.steer).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-a', 'Check the retry cap too');
    expect(input.value).toBe('');
    expect(q('[data-stream-notice]')?.textContent).toContain('Sent');

    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    await settle();
    expect(view.api.stop).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-a');
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // The footer goes when the worker stops running.
    view.setItems([worker({ status: 'interrupted', live: false, acceptingSteer: false }), returned()]);
    await settle();
    expect(foot()).toBeNull();
  });

  it('shows the answer to Stop in place of an earlier Steer notice, and a Stop error as an error', async () => {
    const api = makeApi({
      stop: vi.fn(async () => {
        throw new Error('stop refused');
      }),
    });
    render([worker(), returned()], { api });
    click(pill('sub-a'));
    await settle();

    const input = q<HTMLInputElement>('[data-stream-steer]')!;
    input.value = 'Check the retry cap too';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    click(q<HTMLButtonElement>('[data-stream-steer-send]')!);
    await settle();
    expect(q('[data-stream-notice]')?.textContent).toContain('Sent');

    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    await settle();
    const notice = q('[data-stream-notice]')!;
    expect(notice.textContent).toContain('stop refused');
    expect(notice.textContent).not.toContain('Sent');
    expect(notice.className).toContain('iris-stream-foot-note-err');
  });

  it('keeps a Steer or Stop still in flight from touching the sub-agent swapped to', async () => {
    let answerSteer: (value: { status: string; subagentId: string; text: string }) => void = () => {};
    let answerStop: (value: { found: boolean; subagentId: string }) => void = () => {};
    const api = makeApi({
      steer: vi.fn(() => new Promise<{ status: string; subagentId: string; text: string }>((r) => (answerSteer = r))),
      stop: vi.fn(() => new Promise<{ found: boolean; subagentId: string }>((r) => (answerStop = r))),
    });
    render([worker(), worker({ subagentId: 'sub-c', goal: 'Second running task' })], { api });
    click(pill('sub-a'));
    await settle();

    const type = (text: string) => {
      const input = q<HTMLInputElement>('[data-stream-steer]')!;
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
    };
    type('For the first one');
    click(q<HTMLButtonElement>('[data-stream-steer-send]')!);
    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    expect(q<HTMLButtonElement>('[data-stream-stop]')!.disabled).toBe(true);

    // Swapped before either answer: the new worker's controls are its own.
    click(pill('sub-c'));
    await settle();
    expect(q<HTMLButtonElement>('[data-stream-stop]')!.disabled).toBe(false);
    expect(q<HTMLInputElement>('[data-stream-steer]')!.disabled).toBe(false);
    type('For the second one');

    answerSteer({ status: 'queued', subagentId: 'sub-a', text: 'For the first one' });
    answerStop({ found: true, subagentId: 'sub-a' });
    await settle();
    expect(q('[data-stream-notice]')).toBeNull();
    expect(q<HTMLInputElement>('[data-stream-steer]')!.value).toBe('For the second one');
    expect(q<HTMLButtonElement>('[data-stream-steer-send]')!.disabled).toBe(false);
  });

  it('carries out a Steer or Stop asked for from a right-click menu', async () => {
    const view = render([worker(), returned()]);
    subagentInspection.request('sub-a', 'steer');
    flushSync();
    await settle();
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(q('[data-stream-steer]'));
    expect(subagentInspection.command).toBeNull();
    expect(view.api.steer).not.toHaveBeenCalled();

    subagentInspection.request('sub-a', 'stop');
    flushSync();
    await settle();
    expect(view.api.stop).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'sess-1', 'sub-a');
    expect(subagentInspection.command).toBeNull();
  });

  it('disables steering for a sub-agent that is not taking it yet but still offers Stop', async () => {
    render([worker({ status: 'queued', acceptingSteer: false })]);
    click(pill('sub-a'));
    await settle();
    expect(q<HTMLInputElement>('[data-stream-steer]')!.disabled).toBe(true);
    expect(q<HTMLInputElement>('[data-stream-steer]')!.placeholder).toBe('Not taking steering yet');
    expect(q<HTMLButtonElement>('[data-stream-stop]')!.disabled).toBe(false);
  });

  it('is read-only on a host without the native session connection', async () => {
    const view = render([worker()], { supported: false });
    click(pill('sub-a'));
    await settle();

    expect(isOpen()).toBe(true);
    expect(foot()).toBeNull();
    expect(q('[data-stream-legacy-note]')).not.toBeNull();
    expect(q('[data-stream-tail]')).toBeNull();
    expect(view.api.getTranscript).not.toHaveBeenCalled();
    expect(view.api.getTail).not.toHaveBeenCalled();
    // What the live events reported is still shown.
    expect(q('[data-stream-step]')?.textContent).toContain('read_file');
  });

  it('reads the live log only once it is opened', async () => {
    const view = render([worker()]);
    click(pill('sub-a'));
    await settle();
    expect(view.api.getTail).not.toHaveBeenCalled();

    click(q<HTMLButtonElement>('[data-stream-tail-toggle]')!);
    await settle();
    expect(view.api.getTail).toHaveBeenCalledTimes(1);
    expect(q('[data-stream-tail-text]')?.textContent).toContain('tail line 2');
  });

  it('reads again as the sub-agent reports progress, at a measured pace, and stops on close', async () => {
    const view = render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(1);

    // Three reports in quick succession become one more read, after the gap.
    for (const toolCount of [2, 3, 4]) {
      view.setItems([worker({ toolCount, updatedAt: NOW + toolCount }), returned()]);
    }
    await settle();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(view.api.getTranscript).toHaveBeenCalledTimes(2);

    // A report that arrives with a read pending is dropped when the pane closes.
    view.setItems([worker({ toolCount: 5, updatedAt: NOW + 5000 }), returned()]);
    click(q<HTMLButtonElement>('[data-stream-close]')!);
    await vi.advanceTimersByTimeAsync(10_000);
    view.setItems([worker({ toolCount: 6, updatedAt: NOW + 20_000 }), returned()]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(view.api.getTranscript).toHaveBeenCalledTimes(2);
    expect(secondTick.running).toBe(true); // the pills still show a running timer
  });

  it('keeps what it showed when the gateway goes away and reads again when it reports', async () => {
    let fail = false;
    const base = makeApi();
    const api = makeApi({
      getTranscript: vi.fn(async (...args: Parameters<SubagentApi['getTranscript']>) => {
        if (fail) throw new Error('connection closed');
        return base.getTranscript(...args);
      }),
    });
    const view = render([worker()], { api });
    click(pill('sub-a'));
    await settle();
    expect(q('[data-stream-reasoning]')?.textContent?.trim()).toBe('Start with the transport module.');

    fail = true;
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 2, updatedAt: NOW + 3000 })]);
    await settle();
    expect(q('[data-stream-error]')).not.toBeNull();
    expect(q('[data-stream-reasoning]')?.textContent?.trim()).toBe('Start with the transport module.');
    expect(isOpen()).toBe(true);

    // The gateway is back: the roster is read again, which is a report like any other.
    fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 2, updatedAt: NOW + 9000 })]);
    await settle();
    expect(q('[data-stream-error]')).toBeNull();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(3);
  });

  it('reads at once when Retry is clicked, without waiting out the gap between reads', async () => {
    let fail = true;
    const base = makeApi();
    const api = makeApi({
      getTranscript: vi.fn(async (...args: Parameters<SubagentApi['getTranscript']>) => {
        if (fail) throw new Error('connection closed');
        return base.getTranscript(...args);
      }),
    });
    const view = render([worker()], { api });
    click(pill('sub-a'));
    await settle();
    expect(q('[data-stream-error]')).not.toBeNull();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(1);

    fail = false;
    click(q<HTMLButtonElement>('[data-stream-retry]')!);
    await settle();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(2);
    expect(q('[data-stream-error]')).toBeNull();
    expect(q('[data-stream-reasoning]')?.textContent?.trim()).toBe('Start with the transport module.');
  });

  it('keeps Compare reachable from the agent pane while the stream pane is open', async () => {
    const onCompare = vi.fn();
    render([worker(), returned()], { onCompare });
    click(pill('sub-a'));
    await settle();
    click(document.querySelector<HTMLButtonElement>('[data-agent-pane-compare]')!);
    expect(onCompare).toHaveBeenCalledWith('sub-a', 'sub-b');
    expect(isOpen()).toBe(true);
  });
});
