// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { secondTick } from '../secondTick.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentApi, SubagentState } from '../subagents';
import SubagentActivityGroup from './SubagentActivityGroup.svelte';
import AgentsTab from './AgentsTab.svelte';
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
    continue: vi.fn(async (_a, _s, subagentId, text) => ({
      status: 'dispatched',
      subagentId,
      delegationId: 'del-continued',
      text,
    })),
    stop: vi.fn(async (_a, _s, subagentId) => ({ found: true, subagentId })),
    ...overrides,
  };
}

interface StageProps {
  roster: SessionSubagentRoster | null;
  agentId: string;
  sessionId: string;
  onCompare?: (subagentId?: string) => void;
  onRefresh?: () => void;
  api: SubagentApi;
}

/** Mounts the pills of a turn and, beside them, the chat drawers and the Agents tab. */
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
    ...rest,
    api,
  });
  const pillProps = $state({ roster: { supported, items } });
  for (const [component, componentProps] of [
    [SubagentActivityGroup, pillProps],
    [SubagentStage, props],
    [AgentsTab, {
      active: true,
      api,
      context: {
        session: { agentId: props.agentId, id: props.sessionId },
        get subagents() { return props.roster; },
        onRefreshSubagents: props.onRefresh,
      },
    }],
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
const isOpen = () => !!stream();
const shownWorker = () => stream().dataset.streamWorker;
const pill = (id: string) => document.querySelector<HTMLButtonElement>(`[data-subagent-pill="${id}"]`)!;
const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-agent-pane-row="${id}"]`)!;
const agentLayer = () => document.querySelector<HTMLElement>('[data-agent-pane-layer]')!;
const agentPane = () => document.querySelector<HTMLElement>('[data-agent-pane]')!;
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
    expect(stream()).toBeNull();
    expect(view.api.getTranscript).not.toHaveBeenCalled();
    expect(view.api.getTail).not.toHaveBeenCalled();
  });

  it('opens from a pill on that sub-agent, with its task, model, status and elapsed time', async () => {
    const view = render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();

    expect(isOpen()).toBe(true);
    expect(document.querySelectorAll('[data-agents-tab] [data-stream-pane]')).toHaveLength(1);
    expect(shownWorker()).toBe('sub-a');
    expect(q('[data-stream-task-title]')?.textContent?.trim()).toBe('Audit transport reconnect logic');
    expect(q('[data-stream-task-title]')?.getAttribute('title')).toBe('Audit transport reconnect logic');
    expect(q('[data-stream-model]')?.textContent).toBe('Opus 5.5');
    expect(q('[data-stream-status]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Working · 8s');
    expect(stream().getAttribute('aria-label')).toBe(
      'Sub-agent stream: Opus 5.5: Audit transport reconnect logic',
    );
    // The header's logo orbits while the worker runs.
    expect(stream().querySelector('header [data-working="true"]')).not.toBeNull();
    expect(view.api.getTranscript).toHaveBeenCalledTimes(1);
    expect(view.api.getTranscript).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-a', 200, null);
    expect(q('[data-stream-task]')?.textContent).toContain('Task for sub-a');
    expect(q('[data-stream-reasoning]')?.textContent?.trim()).toBe('Start with the transport module.');
  });

  it('shows the model name on the first line of the stream header when a worker has no known task', async () => {
    render([worker({ goal: 'Subagent: CONTEXT: #88' })]);
    click(pill('sub-a'));
    await settle();

    expect(q('[data-stream-task-title]')).toBeNull();
    expect(q('.iris-stream-name[data-stream-model]')?.textContent).toBe('Opus 5.5');
    expect(q('[data-stream-status]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Working · 8s');
    expect(stream().getAttribute('aria-label')).toBe('Sub-agent stream: Opus 5.5');
  });

  it('opens from a row of the agent pane, without moving the floating list', async () => {
    render([worker(), returned()]);

    const layer = agentLayer();
    click(row('sub-b'));
    await settle();
    expect(agentLayer()).toBe(layer);
    expect(document.querySelectorAll('[data-stream-pane]')).toHaveLength(1);
    expect(isOpen()).toBe(true);
    expect(shownWorker()).toBe('sub-b');
    // The agent pane stays out and usable, and marks the inspected row.
    expect(agentPane().dataset.tucked).toBe('false');
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('true');
    expect(pill('sub-b').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows a returned sub-agent with its output as markdown and a Reply footer', async () => {
    render([worker(), returned()]);
    click(pill('sub-b'));
    await settle();

    expect(q('[data-stream-status]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Returned · 12s');
    expect(stream().querySelector('header [data-working="true"]')).toBeNull();
    expect(q('[data-stream-output] strong')?.textContent).toBe('Verdict');
    expect(q('[data-stream-live]')).toBeNull();
    expect(foot()).not.toBeNull();
    expect(foot()?.dataset.streamFootMode).toBe('reply');
    expect(q<HTMLInputElement>('[data-stream-reply]')?.placeholder).toBe('Reply to Gemini 4 Neon…');
    expect(q<HTMLButtonElement>('[data-stream-reply-send]')?.textContent?.trim()).toBe('Reply');
    expect(q('[data-stream-stop]')).toBeNull();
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
  });

  it('closes on a second click of the same pill or row', async () => {
    render([worker(), returned()]);
    click(pill('sub-a'));
    await settle();
    click(pill('sub-a'));
    expect(isOpen()).toBe(false);
    expect(stream()).toBeNull();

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

    click(pill('sub-a'));
    stream().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(isOpen()).toBe(false);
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
    expect(q('[data-stream-live]')?.textContent).toContain('Running tests');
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

    // The footer switches to Reply (without Stop) when the worker stops running.
    view.setItems([worker({ status: 'interrupted', live: false, acceptingSteer: false }), returned()]);
    await settle();
    expect(foot()?.dataset.streamFootMode).toBe('reply');
    expect(q('[data-stream-reply]')).not.toBeNull();
    expect(q('[data-stream-stop]')).toBeNull();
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

  it('carries out a Steer, Reply, or Stop asked for from a right-click menu', async () => {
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

    subagentInspection.request('sub-b', 'reply');
    flushSync();
    await settle();
    expect(shownWorker()).toBe('sub-b');
    expect(document.activeElement).toBe(q('[data-stream-reply]'));
    expect(subagentInspection.command).toBeNull();
    expect(view.api.continue).not.toHaveBeenCalled();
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
    expect(onCompare).toHaveBeenCalledExactlyOnceWith();
    expect(isOpen()).toBe(true);
  });
});

/** A transcript of `count` finished `read_file` and `search_files` steps, then an answer. */
function longTranscript(count: number, answer: string | null = null) {
  const messages: Array<Record<string, unknown>> = [{ id: 1, role: 'user', content: 'Audit everything', timestamp: 100 }];
  for (let i = 1; i <= count; i += 1) {
    const name = i % 3 === 0 ? 'search_files' : 'read_file';
    messages.push({
      id: i * 10,
      role: 'assistant',
      content: '',
      timestamp: 100 + i * 2,
      tool_calls: [{ id: `call-${i}`, function: { name, arguments: `{"path":"src/file-${i}.ts"}` } }],
    });
    messages.push({ id: i * 10 + 1, role: 'tool', tool_call_id: `call-${i}`, content: `result ${i}`, timestamp: 101 + i * 2 });
  }
  if (answer) messages.push({ id: 9999, role: 'assistant', content: answer, timestamp: 900 });
  return messages;
}

function transcriptApi(pages: (cursor: string | null) => { messages: unknown[]; nextCursor?: string | null }) {
  return makeApi({
    getTranscript: vi.fn(async (_a, sessionId, subagentId, _limit, cursor) => {
      const page = pages(cursor ?? null);
      return {
        sessionId,
        subagentId,
        childSessionId: null,
        available: true,
        running: false,
        nextCursor: page.nextCursor ?? null,
        messages: page.messages as never,
      };
    }),
  });
}

const stepNames = (root: ParentNode = stream()) =>
  [...root.querySelectorAll<HTMLElement>('[data-stream-step]')].map(
    (el) => `${el.querySelector('.iris-stream-step-name')?.textContent} ${el.querySelector('.iris-stream-step-arg')?.textContent}`,
  );

/** Gives the scrolled body a size, which jsdom does not lay out. */
function sizeBody(scrollHeight: number, clientHeight = 400) {
  const body = q<HTMLDivElement>('[data-stream-body]')!;
  const size = { scrollHeight, clientHeight };
  Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => size.scrollHeight });
  Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => size.clientHeight });
  return {
    body,
    grow(to: number) {
      size.scrollHeight = to;
    },
    /** The reader scrolls. */
    scrollTo(top: number) {
      body.scrollTop = top;
      body.dispatchEvent(new Event('scroll'));
      flushSync();
    },
  };
}

describe('SubagentStreamPane: folded steps', () => {
  it('folds the older finished steps into one line and opens them on request', async () => {
    const api = transcriptApi(() => ({ messages: longTranscript(21, 'All **read**.') }));
    render([worker(), returned({ toolCount: 21 })], { api });
    click(pill('sub-b'));
    await settle();

    const toggle = q<HTMLButtonElement>('[data-stream-fold-toggle]')!;
    expect(q('[data-stream-fold-summary]')?.textContent).toBe('18 completed steps (12 read_file, 6 search_files)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // The newest three stay in view, each with what it was for and how long it took.
    expect(stepNames()).toEqual([
      'read_file src/file-19.ts',
      'read_file src/file-20.ts',
      'search_files src/file-21.ts',
    ]);
    expect(q('[data-step-duration]')?.textContent?.trim()).toBe('1.0s');

    click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const folded = q('[data-stream-fold-steps]')!;
    expect(folded.id).toBe(toggle.getAttribute('aria-controls'));
    expect(stepNames(folded)).toHaveLength(18);
    expect(stepNames()).toHaveLength(21);
    expect(stepNames()[0]).toBe('read_file src/file-1.ts');

    click(toggle);
    expect(q('[data-stream-fold-steps]')).toBeNull();
    expect(stepNames()).toHaveLength(3);
  });

  it('keeps a step the reader opened in view while newer steps fold the ones around it', async () => {
    let count = 5;
    const api = transcriptApi(() => ({ messages: longTranscript(count) }));
    const view = render([worker({ toolCount: 5, recentTools: [] })], { api });
    click(pill('sub-a'));
    await settle();
    expect(q('[data-stream-fold-summary]')?.textContent).toBe('2 completed steps (2 read_file)');

    // Step 3 is opened, then the worker makes four more.
    const third = [...stream().querySelectorAll<HTMLElement>('[data-stream-step]')][0];
    click(third.querySelector<HTMLButtonElement>('[data-stream-step-toggle]')!);
    expect(third.querySelector('[data-stream-step-detail]')?.textContent).toContain('result 3');
    count = 9;
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 9, recentTools: [], updatedAt: NOW + 3000 })]);
    await settle();

    expect(q('[data-stream-fold-summary]')?.textContent).toBe('5 completed steps (4 read_file, 1 search_files)');
    expect(stepNames()).toEqual([
      'search_files src/file-3.ts',
      'read_file src/file-7.ts',
      'read_file src/file-8.ts',
      'search_files src/file-9.ts',
    ]);
    expect(q('[data-stream-step-detail]')?.textContent).toContain('result 3');
  });

  it('draws a step as a light line, boxed only once it is opened', async () => {
    const source = (await import('./SubagentStreamPane.svelte?raw')).default;
    const css = source.slice(source.indexOf('<style>'));
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect([selector, start >= 0]).toEqual([selector, true]);
      return css.slice(start, css.indexOf('}', start));
    };
    expect(rule('  .iris-stream-step')).not.toMatch(/background:|box-shadow/);
    expect(rule('.iris-stream-step[data-step-open]')).toMatch(/box-shadow/);
    expect(rule('.iris-stream-step-row')).toMatch(/padding:\s*3px 8px;/);
    expect(rule('.iris-stream-steps')).toMatch(/gap:\s*1px;/);
  });
});

describe('SubagentStreamPane: the newest page of a long transcript', () => {
  it('shows the newest steps and the true answer, and reads earlier steps only when asked', async () => {
    const all = longTranscript(12, 'The **final** verdict.');
    const api = transcriptApi((cursor) =>
      cursor === 'older-1'
        ? { messages: all.slice(0, 9), nextCursor: null }
        : { messages: all.slice(9), nextCursor: 'older-1' },
    );
    const view = render([worker(), returned({ toolCount: 12 })], { api });
    click(pill('sub-b'));
    await settle();

    expect(view.api.getTranscript).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'sess-1', 'sub-b', 200, null);
    expect(q('[data-stream-output]')?.textContent).toContain('final verdict');
    // Steps 5 to 12 are on the page; the task is not, so the roster's goal stands in.
    expect(q('[data-stream-fold-summary]')?.textContent).toBe('5 completed steps (3 read_file, 2 search_files)');
    expect(stepNames()[2]).toBe('search_files src/file-12.ts');
    expect(q('[data-stream-task]')?.textContent).toContain('Check test coverage');

    const older = q<HTMLButtonElement>('[data-stream-load-older]')!;
    expect(older.textContent?.trim()).toBe('Show earlier steps');
    click(older);
    await settle();
    expect(view.api.getTranscript).toHaveBeenLastCalledWith('agent-alpha', 'sess-1', 'sub-b', 200, 'older-1');
    expect(q('[data-stream-fold-summary]')?.textContent).toBe('9 completed steps (6 read_file, 3 search_files)');
    expect(q('[data-stream-task]')?.textContent).toContain('Audit everything');
    // The start of the run is held now: there is nothing earlier to ask for.
    expect(q('[data-stream-load-older]')).toBeNull();
    expect(q('[data-stream-output]')?.textContent).toContain('final verdict');
  });

  it('keeps the rows that slide off the newest page once the earlier steps are held', async () => {
    // A page is 12 rows here: the last six steps. The worker is on step 10, then 12, then 15.
    let count = 10;
    const api = transcriptApi((cursor) => {
      const all = longTranscript(count);
      return cursor === 'older-1'
        ? { messages: all.slice(0, 9), nextCursor: null }
        : { messages: all.slice(-12), nextCursor: 'older-1' };
    });
    const view = render([worker({ toolCount: 10, recentTools: [] })], { api });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-load-older]')!);
    await settle();
    expect(q('[data-stream-load-older]')).toBeNull();

    const allSteps = (n: number) =>
      Array.from({ length: n }, (_, k) => `${(k + 1) % 3 === 0 ? 'search_files' : 'read_file'} src/file-${k + 1}.ts`);
    click(q<HTMLButtonElement>('[data-stream-fold-toggle]')!);
    expect(stepNames()).toEqual(allSteps(10));

    for (const next of [12, 15]) {
      count = next;
      await vi.advanceTimersByTimeAsync(3000);
      view.setItems([worker({ toolCount: next, recentTools: [], updatedAt: NOW + next * 1000 })]);
      await settle();
      // Every step from the first to the newest, each once: none lost between the pages.
      expect(stepNames()).toEqual(allSteps(next));
    }
    expect(q('[data-stream-task]')?.textContent).toContain('Audit everything');
    expect(q('[data-stream-load-older]')).toBeNull();
  });

  it('lets the earlier steps go when the run moved on by more than a page', async () => {
    let count = 10;
    const api = transcriptApi((cursor) => {
      const all = longTranscript(count);
      return cursor ? { messages: all.slice(0, 9), nextCursor: null } : { messages: all.slice(-12), nextCursor: `older-${count}` };
    });
    const view = render([worker({ toolCount: 10, recentTools: [] })], { api });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-load-older]')!);
    await settle();
    expect(q('[data-stream-load-older]')).toBeNull();

    count = 30;
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 30, recentTools: [], updatedAt: NOW + 30_000 })]);
    await settle();
    // Only the newest page is shown, with the way back to the steps before it.
    click(q<HTMLButtonElement>('[data-stream-fold-toggle]')!);
    expect(stepNames()[0]).toBe('read_file src/file-25.ts');
    expect(stepNames()).toHaveLength(6);
    expect(q('[data-stream-load-older]')).not.toBeNull();
  });

  it('does not repeat the steps of the page as live steps of a long run', async () => {
    const all = longTranscript(40);
    const api = transcriptApi(() => ({ messages: all.slice(-20), nextCursor: 'older-1' }));
    const recent = Array.from({ length: 30 }, (_, k) => {
      const i = 11 + k;
      return { tool: i % 3 === 0 ? 'search_files' : 'read_file', preview: `src/file-${i}.ts`, at: NOW - 60_000 + i * 1000 };
    });
    render([worker({ toolCount: 40, recentTools: recent })], { api });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-fold-toggle]')!);
    expect(stepNames()).toEqual(Array.from({ length: 10 }, (_, k) => {
      const i = 31 + k;
      return `${i % 3 === 0 ? 'search_files' : 'read_file'} src/file-${i}.ts`;
    }));
  });

  it('says so when the earlier steps cannot be read, and can be asked again', async () => {
    const all = longTranscript(6);
    let fail = true;
    const api = makeApi({
      getTranscript: vi.fn(async (_a, sessionId, subagentId, _limit, cursor) => {
        if (cursor && fail) throw new Error('gateway away');
        return {
          sessionId,
          subagentId,
          childSessionId: null,
          available: true,
          running: false,
          nextCursor: cursor ? null : 'older-1',
          messages: (cursor ? all.slice(0, 7) : all.slice(7)) as never,
        };
      }),
    });
    render([worker(), returned({ toolCount: 6 })], { api });
    click(pill('sub-b'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-load-older]')!);
    await settle();
    expect(q('[data-stream-older-error]')?.textContent).toContain('gateway away');
    fail = false;
    click(q<HTMLButtonElement>('[data-stream-load-older]')!);
    await settle();
    expect(q('[data-stream-older-error]')).toBeNull();
    expect(stepNames()).toHaveLength(3);
    expect(q('[data-stream-fold-summary]')?.textContent).toContain('3 completed steps');
  });
});

describe('SubagentStreamPane: live steps', () => {
  it('spins the newest live step when the roster is ahead of the transcript', async () => {
    const api = transcriptApi(() => ({
      messages: [
        { id: 1, role: 'user', content: 'Task', timestamp: 100 },
        { id: 2, role: 'assistant', content: '', timestamp: 101, tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"src/transport.ts"}' } }] },
      ],
    }));
    render(
      [
        worker({
          toolCount: 2,
          recentTools: [
            { tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 },
            { tool: 'terminal', preview: 'pnpm test', at: NOW - 500 },
          ],
        }),
      ],
      { api },
    );
    click(pill('sub-a'));
    await settle();
    const steps = [...stream().querySelectorAll<HTMLElement>('[data-stream-step]')];
    expect(steps.map((el) => el.dataset.stepState)).toEqual(['done', 'running']);
    expect(steps[0].querySelector('[data-step-spinner]')).toBeNull();
    expect(steps[1].querySelector('[data-step-spinner]')).not.toBeNull();
  });

  it('keeps a live step open, as one row, when more steps arrive and when the transcript catches up', async () => {
    let messages: unknown[] = [{ id: 1, role: 'user', content: 'Task', timestamp: 100 }];
    const api = transcriptApi(() => ({ messages }));
    const terminal = { tool: 'terminal', preview: 'pnpm test', at: NOW - 3000 };
    const view = render([worker({ toolCount: 1, recentTools: [terminal] })], { api });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-step-toggle]')!);
    expect(stream().querySelectorAll('[data-stream-step-detail]')).toHaveLength(1);

    // Another step is reported: the opened one is still the terminal call, and still open.
    const search = { tool: 'search_files', preview: 'backoff', at: NOW - 100 };
    view.setItems([worker({ toolCount: 2, recentTools: [terminal, search], updatedAt: NOW + 1 })]);
    await settle();
    expect(stepNames()).toEqual(['terminal pnpm test', 'search_files backoff']);
    const open = () => [...stream().querySelectorAll<HTMLElement>('[data-stream-step][data-step-open]')];
    expect(open().map((el) => el.querySelector('.iris-stream-step-name')?.textContent)).toEqual(['terminal']);

    // The transcript now holds the terminal call, with its output.
    messages = [
      ...messages,
      { id: 2, role: 'assistant', content: '', timestamp: 101, tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"pnpm test"}' } }] },
      { id: 3, role: 'tool', tool_call_id: 'c1', content: '12 passed', timestamp: 104 },
    ];
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 2, recentTools: [terminal, search], updatedAt: NOW + 3001 })]);
    await settle();
    expect(stepNames()).toEqual(['terminal pnpm test', 'search_files backoff']);
    expect(open()).toHaveLength(1);
    expect(open()[0].querySelector('[data-stream-step-detail]')?.textContent).toContain('12 passed');
    // And it closes again with one click.
    click(open()[0].querySelector<HTMLButtonElement>('[data-stream-step-toggle]')!);
    expect(open()).toHaveLength(0);
  });
});

describe('SubagentStreamPane: following the end', () => {
  const step = (i: number) => ({ tool: 'read_file', preview: `src/file-${i}.ts`, at: NOW + i });
  const noTranscript = () =>
    makeApi({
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

  it('keeps the end of a running stream in view as steps arrive', async () => {
    const view = render([worker({ recentTools: [step(1)] })], { api: noTranscript() });
    click(pill('sub-a'));
    await settle();
    const size = sizeBody(900);
    expect(q('[data-stream-jump]')).toBeNull();

    size.grow(1200);
    view.setItems([worker({ toolCount: 2, recentTools: [step(1), step(2)], updatedAt: NOW + 5 })]);
    await settle();
    expect(size.body.scrollTop).toBe(1200);

    // A line of the live log, and a new line of activity, are followed too.
    size.grow(1500);
    view.setItems([worker({ toolCount: 2, recentTools: [step(1), step(2)], lastToolPreview: 'src/other.ts', updatedAt: NOW + 6 })]);
    await settle();
    expect(size.body.scrollTop).toBe(1500);
  });

  it('stops following when the reader scrolls up, and follows again from Jump to latest', async () => {
    const view = render([worker({ recentTools: [step(1)] })], { api: noTranscript() });
    click(pill('sub-a'));
    await settle();
    const size = sizeBody(1200);
    size.scrollTo(800);
    expect(q('[data-stream-jump]')).toBeNull();

    size.scrollTo(300);
    const jump = q<HTMLButtonElement>('[data-stream-jump]')!;
    expect(jump.textContent?.trim()).toBe('Jump to latest');

    // New steps leave the reader where they are.
    size.grow(1600);
    view.setItems([worker({ toolCount: 2, recentTools: [step(1), step(2)], updatedAt: NOW + 5 })]);
    await settle();
    expect(size.body.scrollTop).toBe(300);

    click(jump);
    expect(size.body.scrollTop).toBe(1600);
    expect(q('[data-stream-jump]')).toBeNull();
    size.grow(1900);
    view.setItems([worker({ toolCount: 3, recentTools: [step(1), step(2), step(3)], updatedAt: NOW + 9 })]);
    await settle();
    expect(size.body.scrollTop).toBe(1900);
  });

  it('follows again once the reader scrolls back near the end', async () => {
    const view = render([worker({ recentTools: [step(1)] })], { api: noTranscript() });
    click(pill('sub-a'));
    await settle();
    const size = sizeBody(1200);
    size.scrollTo(100);
    expect(q('[data-stream-jump]')).not.toBeNull();
    size.scrollTo(770);
    expect(q('[data-stream-jump]')).toBeNull();
    size.grow(1400);
    view.setItems([worker({ toolCount: 2, recentTools: [step(1), step(2)], updatedAt: NOW + 5 })]);
    await settle();
    expect(size.body.scrollTop).toBe(1400);
  });

  it('opens a finished sub-agent at the top, with nothing to jump to', async () => {
    render([worker(), returned()]);
    click(pill('sub-b'));
    await settle();
    const size = sizeBody(1200);
    expect(size.body.scrollTop).toBe(0);
    size.scrollTo(200);
    expect(q('[data-stream-jump]')).toBeNull();
  });
});

describe('SubagentStreamPane: Steer, Stop and the live log at the edges', () => {
  const type = (text: string) => {
    const input = q<HTMLInputElement>('[data-stream-steer]')!;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };
  type Steer = { status: string; subagentId: string; text: string };
  type Stop = { found: boolean; subagentId: string };

  it('lets go of a Steer and a Stop in flight when the pane is shut and opened on the same sub-agent', async () => {
    let answerSteer: (value: Steer) => void = () => {};
    let answerStop: (value: Stop) => void = () => {};
    const onRefresh = vi.fn();
    const api = makeApi({
      steer: vi.fn(() => new Promise<Steer>((r) => (answerSteer = r))),
      stop: vi.fn(() => new Promise<Stop>((r) => (answerStop = r))),
    });
    render([worker()], { api, onRefresh });
    click(pill('sub-a'));
    await settle();
    type('Look at the cap');
    click(q<HTMLButtonElement>('[data-stream-steer-send]')!);
    expect(q<HTMLButtonElement>('[data-stream-steer-send]')!.textContent?.trim()).toBe('Sending…');

    click(pill('sub-a'));
    expect(isOpen()).toBe(false);
    click(pill('sub-a'));
    await settle();
    // Not still "Sending…": the field can be used at once.
    expect(q<HTMLButtonElement>('[data-stream-steer-send]')!.textContent?.trim()).toBe('Steer');
    expect(q<HTMLInputElement>('[data-stream-steer]')!.disabled).toBe(false);

    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    expect(q<HTMLButtonElement>('[data-stream-stop]')!.textContent?.trim()).toBe('Stopping…');
    click(pill('sub-a'));
    click(pill('sub-a'));
    await settle();
    expect(q<HTMLButtonElement>('[data-stream-stop]')!.disabled).toBe(false);

    // The late answers change nothing in the new opening, and ask for no roster read.
    type('Typed since');
    answerSteer({ status: 'queued', subagentId: 'sub-a', text: 'Look at the cap' });
    answerStop({ found: true, subagentId: 'sub-a' });
    await settle();
    expect(q('[data-stream-notice]')).toBeNull();
    expect(q<HTMLInputElement>('[data-stream-steer]')!.value).toBe('Typed since');
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('asks for the roster again only for a Stop whose sub-agent is still the one shown', async () => {
    let answerStop: (value: Stop) => void = () => {};
    const onRefresh = vi.fn();
    const api = makeApi({ stop: vi.fn(() => new Promise<Stop>((r) => (answerStop = r))) });
    render([worker(), worker({ subagentId: 'sub-c', goal: 'Second running task' })], { api, onRefresh });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    click(pill('sub-c'));
    await settle();
    answerStop({ found: true, subagentId: 'sub-a' });
    await settle();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(q('[data-stream-notice]')).toBeNull();
  });

  it('does not ask for the roster again when Stop fails', async () => {
    const onRefresh = vi.fn();
    const api = makeApi({
      stop: vi.fn(async () => {
        throw new Error('stop refused');
      }),
    });
    render([worker()], { api, onRefresh });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    await settle();
    expect(q('[data-stream-notice]')?.textContent).toContain('stop refused');
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('keeps the answer to Stop when a Steer asked before it answers later, and holds Steer while stopping', async () => {
    let answerSteer: (value: Steer) => void = () => {};
    let answerStop: (value: Stop) => void = () => {};
    const api = makeApi({
      steer: vi.fn(() => new Promise<Steer>((r) => (answerSteer = r))),
      stop: vi.fn(() => new Promise<Stop>((r) => (answerStop = r))),
    });
    render([worker()], { api });
    click(pill('sub-a'));
    await settle();
    type('Look at the cap');
    click(q<HTMLButtonElement>('[data-stream-steer-send]')!);
    click(q<HTMLButtonElement>('[data-stream-stop]')!);
    // A worker that is being stopped is not steered.
    expect(q<HTMLInputElement>('[data-stream-steer]')!.disabled).toBe(true);

    answerStop({ found: true, subagentId: 'sub-a' });
    await settle();
    expect(q('[data-stream-notice]')?.textContent).toContain('Stop requested');
    answerSteer({ status: 'queued', subagentId: 'sub-a', text: 'Look at the cap' });
    await settle();
    // The Steer went through (its text is cleared) but the newer request keeps the notice.
    expect(q('[data-stream-notice]')?.textContent).toContain('Stop requested');
    expect(q<HTMLInputElement>('[data-stream-steer]')!.value).toBe('');
    expect(q<HTMLButtonElement>('[data-stream-steer-send]')!.textContent?.trim()).toBe('Steer');
    expect(api.steer).toHaveBeenCalledTimes(1);
  });

  it('says that the live log could not be read again, over the lines it read before', async () => {
    let fail = false;
    const api = makeApi({
      getTail: vi.fn(async (_a, _s, subagentId) => {
        if (fail) throw new Error('log gone');
        return { subagentId, available: true, text: 'tail line 1\ntail line 2', truncated: false };
      }),
    });
    const view = render([worker()], { api });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-tail-toggle]')!);
    await settle();
    expect(q('[data-stream-tail-text]')?.textContent).toContain('tail line 2');
    expect(q('[data-stream-tail-error]')).toBeNull();

    fail = true;
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 2, updatedAt: NOW + 3000 })]);
    await settle();
    const error = q('[data-stream-tail-error]')!;
    expect(error.textContent).toContain('log gone');
    expect(error.textContent).toContain('last lines that were read');
    expect(q('[data-stream-tail-text]')?.textContent).toContain('tail line 2');

    // The next read that works takes the error away.
    fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    view.setItems([worker({ toolCount: 3, updatedAt: NOW + 6000 })]);
    await settle();
    expect(q('[data-stream-tail-error]')).toBeNull();
  });

  it('says that the live log could not be read when nothing was read before', async () => {
    const api = makeApi({
      getTail: vi.fn(async () => {
        throw new Error('log gone');
      }),
    });
    render([worker()], { api });
    click(pill('sub-a'));
    await settle();
    click(q<HTMLButtonElement>('[data-stream-tail-toggle]')!);
    await settle();
    const error = q('[data-stream-tail-error]')!;
    expect(error.textContent).toContain('log gone');
    expect(error.textContent).not.toContain('last lines');
  });
});

describe('SubagentStreamPane: Reply to finished sub-agents and multi-turn stream', () => {
  const typeReply = (text: string) => {
    const input = q<HTMLInputElement>('[data-stream-reply]')!;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  };

  it('sends a Reply to a finished worker and handles dispatched, rejected, unsupported, and error outcomes', async () => {
    const onRefresh = vi.fn();
    const responses = [
      async () => ({ status: 'dispatched', subagentId: 'sub-b', delegationId: 'del-2', text: 'Check auth too' }),
      async () => ({ status: 'rejected', subagentId: 'sub-b', text: 'Try again', reason: 'Delegation spawning is paused.' }),
      async () => ({ status: 'unsupported', subagentId: 'sub-b', text: 'Old bridge', reason: 'Update and sync the Iris gateway bridge plugin.' }),
      async () => { throw new Error('gateway disconnected'); },
    ];
    let idx = 0;
    const api = makeApi({
      continue: vi.fn(async () => responses[idx++]()),
    });

    render([worker(), returned({ status: 'failed' })], { api, onRefresh });
    click(pill('sub-b'));
    await settle();

    // 1. Dispatched clears draft, shows ok notice, and refreshes roster.
    typeReply('Check auth too');
    click(q<HTMLButtonElement>('[data-stream-reply-send]')!);
    await settle();
    expect(api.continue).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-b', 'Check auth too');
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('');
    expect(q('[data-stream-notice]')?.textContent).toContain('Reply sent. Continuing sub-agent');
    expect(q('[data-stream-notice]')?.className).toContain('iris-stream-foot-note-ok');
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 2. Rejected keeps draft text and displays reason.
    typeReply('Try again');
    click(q<HTMLButtonElement>('[data-stream-reply-send]')!);
    await settle();
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('Try again');
    expect(q('[data-stream-notice]')?.textContent).toContain('Delegation spawning is paused.');
    expect(q('[data-stream-notice]')?.className).toContain('iris-stream-foot-note-warn');
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 3. Unsupported keeps draft text and displays upgrade guidance.
    typeReply('Old bridge');
    click(q<HTMLButtonElement>('[data-stream-reply-send]')!);
    await settle();
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('Old bridge');
    expect(q('[data-stream-notice]')?.textContent).toContain('Update and sync the Iris gateway bridge plugin.');

    // 4. Error keeps draft text and displays error tone.
    typeReply('After drop');
    click(q<HTMLButtonElement>('[data-stream-reply-send]')!);
    await settle();
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('After drop');
    expect(q('[data-stream-notice]')?.textContent).toContain('gateway disconnected');
    expect(q('[data-stream-notice]')?.className).toContain('iris-stream-foot-note-err');
  });

  it('preserves draft text when a live worker finishes mid-typing or a racing Steer is rejected', async () => {
    let answerSteer: (value: { status: string; subagentId: string; text: string }) => void = () => {};
    const api = makeApi({
      steer: vi.fn(() => new Promise<{ status: string; subagentId: string; text: string }>((r) => (answerSteer = r))),
    });
    const view = render([worker()], { api });
    click(pill('sub-a'));
    await settle();

    const input = q<HTMLInputElement>('[data-stream-steer]')!;
    input.value = 'Please verify the retry cap';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // User clicks Steer right as the worker finishes.
    click(q<HTMLButtonElement>('[data-stream-steer-send]')!);
    view.setItems([worker({ status: 'completed', live: false, acceptingSteer: false, summary: 'Done.' })]);
    await settle();

    // Same input keeps its draft and is now in Reply mode.
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('Please verify the retry cap');

    answerSteer({ status: 'rejected', subagentId: 'sub-a', text: 'Please verify the retry cap' });
    await settle();
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('Please verify the retry cap');
    expect(q('[data-stream-notice]')?.textContent).toContain('finished first');

    // Sending now dispatches as Reply.
    click(q<HTMLButtonElement>('[data-stream-reply-send]')!);
    await settle();
    expect(api.continue).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-a', 'Please verify the retry cap');
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('');
  });

  it('drops an in-flight Reply when swapping workers or closing and reopening the pane', async () => {
    let answerReply: (value: { status: string; subagentId: string; text: string }) => void = () => {};
    const onRefresh = vi.fn();
    const api = makeApi({
      continue: vi.fn(() => new Promise<{ status: string; subagentId: string; text: string }>((r) => (answerReply = r))),
    });
    render([returned({ subagentId: 'sub-b' }), returned({ subagentId: 'sub-c', goal: 'Another finished task' })], {
      api,
      onRefresh,
    });
    click(pill('sub-b'));
    await settle();

    typeReply('Follow up for sub-b');
    click(q<HTMLButtonElement>('[data-stream-reply-send]')!);
    expect(q<HTMLButtonElement>('[data-stream-reply-send]')!.textContent?.trim()).toBe('Sending…');

    // Swap to sub-c before sub-b's reply answers.
    click(pill('sub-c'));
    await settle();
    expect(q<HTMLButtonElement>('[data-stream-reply-send]')!.textContent?.trim()).toBe('Reply');
    typeReply('Draft for sub-c');

    answerReply({ status: 'dispatched', subagentId: 'sub-b', text: 'Follow up for sub-b' });
    await settle();
    expect(q<HTMLInputElement>('[data-stream-reply]')!.value).toBe('Draft for sub-c');
    expect(q('[data-stream-notice]')).toBeNull();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('renders multi-turn sub-agent conversations in chronological order (initial task, reply, follow-up, second reply)', async () => {
    const api = transcriptApi(() => ({
      messages: [
        { id: 1, role: 'user', content: 'Audit the theme tokens', timestamp: 100 },
        {
          id: 2,
          role: 'assistant',
          content: '',
          reasoning: 'Read dusk theme first.',
          timestamp: 101,
          tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"src/theme.css"}' } }],
        },
        { id: 3, role: 'tool', tool_call_id: 'c1', content: 'ok', timestamp: 102 },
        { id: 4, role: 'assistant', content: 'Dusk passes. Check high-contrast too?', timestamp: 105 },
        { id: 5, role: 'user', content: 'Yes, check high-contrast as well.', timestamp: 200 },
        {
          id: 6,
          role: 'assistant',
          content: '',
          reasoning: 'Checking high-contrast tokens.',
          timestamp: 201,
          tool_calls: [{ id: 'c2', function: { name: 'read_file', arguments: '{"path":"src/hc.css"}' } }],
        },
        { id: 7, role: 'tool', tool_call_id: 'c2', content: 'ok', timestamp: 203 },
        { id: 8, role: 'assistant', content: 'High-contrast tokens also pass AA.', timestamp: 205 },
      ],
    }));

    render([returned({ toolCount: 2 })], { api });
    click(pill('sub-b'));
    await settle();

    expect(q('[data-stream-task]')?.textContent).toContain('Audit the theme tokens');
    expect(q('[data-stream-turn-output]')?.textContent).toContain('Dusk passes. Check high-contrast too?');
    const followUp = q('[data-stream-followup]')!;
    expect(followUp.dataset.streamUserKind).toBe('followup');
    expect(followUp.textContent).toContain('Follow-up');
    expect(followUp.textContent).toContain('Yes, check high-contrast as well.');
    expect(q('[data-stream-output]')?.textContent).toContain('High-contrast tokens also pass AA.');
    expect(stepNames()).toEqual(['read_file src/theme.css', 'read_file src/hc.css']);
  });
});
