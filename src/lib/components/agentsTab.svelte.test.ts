// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { SUBAGENT_NEEDS_SESSION_CONNECTION } from '../contextMenus/subagents';
import { chooseMenuItem, menuItemById, menuLabels, rightClick } from '../contextMenus/menuTestKit';
import { subagentInspection } from '../subagentInspection.svelte';
import type { AgentsTabApi, SessionSubagentRoster } from '../subagents';
import type { SessionSummary } from '../types';
import AgentsTab from './AgentsTab.svelte';

let mounted: Record<string, unknown> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  subagentInspection.bindSession(null);
  _resetContextMenuForTest();
});

beforeEach(() => {
  _resetContextMenuForTest({ desktop: true });
});

const demoSession: SessionSummary = {
  id: 'sess-1',
  agentId: 'agent-alpha',
  agentName: 'Agent Alpha',
  agentColor: '#38bdf8',
  hostId: 'host-local',
  title: 'Demo Session',
  preview: '',
  projectName: 'demo-app',
  cwd: '/workspace/demo-app',
  gitBranch: 'main',
  model: null,
  provider: null,
  status: 'idle',
  messageCount: 4,
  createdAt: 1_797_000_000,
  updatedAt: 1_797_000_000,
  source: 'local',
  pinned: false,
  archived: false,
};

function makeApi(overrides: Partial<AgentsTabApi> = {}): AgentsTabApi {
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
      childSessionId: 'child-1',
      available: true,
      running: false,
      nextCursor: null,
      messages: [
        { id: 1, role: 'assistant', content: 'Verified child transcript message' },
      ],
    })),
    steer: vi.fn(async (_a, _s, subagentId, text) => ({
      status: 'queued',
      subagentId,
      text,
    })),
    stop: vi.fn(async (_a, _s, subagentId) => ({
      found: true,
      subagentId,
    })),
    ...overrides,
  };
}

describe('AgentsTab', () => {
  it('shows a native-connection notice on legacy HTTP API hosts', () => {
    mounted = mount(AgentsTab, {
      target: document.body,
      props: {
        active: true,
        context: {
          session: demoSession,
          subagents: { supported: false, items: [] },
        },
        api: makeApi(),
      },
    });
    flushSync();

    expect(document.body.textContent).toContain('Native session connection required');
  });

  it('drills into a worker, steers with server ack, stops, and loads transcript + live log', async () => {
    const api = makeApi();
    const roster: SessionSubagentRoster = {
      supported: true,
      items: [
        {
          subagentId: 'sub-1',
          depth: 0,
          goal: 'Compare gateway contracts',
          model: 'anthropic/claude-opus-5-5',
          status: 'running',
          live: true,
          acceptingSteer: true,
          toolCount: 3,
          recentTools: [{ tool: 'read_file', preview: 'docs/transport.md', at: 1000 }],
          filesRead: ['docs/transport.md'],
          filesWritten: [],
          startedAt: Date.now() - 4000,
          updatedAt: Date.now(),
        },
      ],
    };

    mounted = mount(AgentsTab, {
      target: document.body,
      props: {
        active: true,
        context: {
          session: demoSession,
          subagents: roster,
        },
        api,
      },
    });
    flushSync();

    const row = document.querySelector<HTMLButtonElement>('[data-rail-subagent="sub-1"]');
    expect(row).not.toBeNull();
    row!.click();
    flushSync();

    expect(document.body.textContent).toContain('Compare gateway contracts');
    expect(document.body.textContent).toContain('docs/transport.md');

    // Steer
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Steer worker"]')!;
    input.value = 'Focus on WS reconnect';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    const form = input.closest('form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    expect(api.steer).toHaveBeenCalledWith(
      'agent-alpha',
      'sess-1',
      'sub-1',
      'Focus on WS reconnect',
    );
    expect(document.body.textContent).toContain('Queued for worker');

    // Switch to Transcript tab
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    tabs.find((b) => b.textContent?.includes('Transcript'))!.click();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    expect(api.getTranscript).toHaveBeenCalled();
    expect(document.body.textContent).toContain('Verified child transcript message');

    // Switch to Live log tab
    tabs.find((b) => b.textContent?.includes('Live log'))!.click();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    expect(api.getTail).toHaveBeenCalled();
    expect(document.body.textContent).toContain('tail line 1');
  });

  it('shows the worker the host has selected and returns to the roster when the host clears it', () => {
    const worker: SessionSubagentRoster['items'][number] = {
      subagentId: 'sub-1',
      depth: 0,
      goal: 'Subagent: CONTEXT: #88 **Compare** gateway contracts',
      status: 'completed',
      live: false,
      acceptingSteer: false,
      toolCount: 0,
      recentTools: [],
      filesRead: [],
      filesWritten: [],
      startedAt: Date.now() - 4000,
      updatedAt: Date.now(),
    };
    const onSelectSubagent = vi.fn();
    const context = $state({
      session: demoSession,
      subagents: { supported: true, items: [worker] } as SessionSubagentRoster,
      selectedSubagentId: 'sub-1' as string | null,
      onSelectSubagent,
    });

    mounted = mount(AgentsTab, {
      target: document.body,
      props: { active: true, context, api: makeApi() },
    });
    flushSync();

    // The detail view, titled without the prompt's labels or markdown.
    expect(document.querySelector('input[aria-label="Steer worker"]')).not.toBeNull();
    expect(document.body.textContent).toContain('#88 Compare gateway contracts');
    expect(document.body.textContent).not.toContain('**');
    expect(document.body.textContent).not.toContain('CONTEXT');

    // Cleared from outside the tab, as a second click on the worker's pill does.
    context.selectedSubagentId = null;
    flushSync();
    expect(document.querySelector('input[aria-label="Steer worker"]')).toBeNull();
    expect(document.querySelector('[data-rail-subagent="sub-1"]')).not.toBeNull();

    // A click in the roster asks the host, which owns the selection.
    document.querySelector<HTMLButtonElement>('[data-rail-subagent="sub-1"]')!.click();
    flushSync();
    expect(onSelectSubagent).toHaveBeenLastCalledWith('sub-1');
    expect(document.querySelector('input[aria-label="Steer worker"]')).toBeNull();
  });

  it('drops one worker\'s notices, draft and log when the host swaps to another worker', async () => {
    const make = (subagentId: string, goal: string): SessionSubagentRoster['items'][number] => ({
      subagentId,
      depth: 0,
      goal,
      status: 'running',
      live: true,
      acceptingSteer: true,
      toolCount: 0,
      recentTools: [],
      filesRead: [],
      filesWritten: [],
      startedAt: Date.now() - 4000,
      updatedAt: Date.now(),
    });
    const api = makeApi({
      getTail: vi.fn(async () => {
        throw new Error('tail unavailable');
      }),
    });
    const context = $state({
      session: demoSession,
      subagents: {
        supported: true,
        items: [make('sub-1', 'Audit the transport'), make('sub-2', 'Check test coverage')],
      } as SessionSubagentRoster,
      selectedSubagentId: 'sub-1' as string | null,
      onSelectSubagent: vi.fn(),
    });

    mounted = mount(AgentsTab, {
      target: document.body,
      props: { active: true, context, api },
    });
    flushSync();

    const button = (label: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
        (el) => el.textContent?.trim() === label,
      )!;
    const steerInput = () =>
      document.querySelector<HTMLInputElement>('input[aria-label="Steer worker"]')!;

    // A stop notice, a failed live log and a half-written steer, all for the first worker.
    button('Stop').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Stop requested'));
    button('Live log').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('tail unavailable'));
    steerInput().value = 'narrow the scope';
    steerInput().dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Swapped from outside the tab, as a click on another worker's pill does.
    context.selectedSubagentId = 'sub-2';
    flushSync();
    await Promise.resolve();
    flushSync();

    expect(document.body.textContent).toContain('Check test coverage');
    expect(document.body.textContent).not.toContain('Stop requested');
    expect(document.body.textContent).not.toContain('tail unavailable');
    expect(steerInput().value).toBe('');
    expect(button('Activity').getAttribute('aria-selected')).toBe('true');
    expect(api.getTail).toHaveBeenCalledTimes(1);
  });
});

describe('right-click on a worker row', () => {
  const liveWorker = {
    subagentId: 'sub-1',
    depth: 0,
    goal: 'Compare gateway contracts',
    model: 'provider-a/model-one',
    status: 'running' as const,
    live: true,
    acceptingSteer: true,
    toolCount: 3,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: 1_797_000_000_000,
    updatedAt: 1_797_000_004_000,
  };
  const doneWorker = {
    ...liveWorker,
    subagentId: 'sub-2',
    goal: 'Check test coverage',
    status: 'completed' as const,
    live: false,
    acceptingSteer: false,
    summary: 'Coverage looks solid.',
  };
  const row = (id: string) => document.querySelector<HTMLButtonElement>(`[data-rail-subagent="${id}"]`)!;

  function renderTab(roster: SessionSubagentRoster, extra: Record<string, unknown> = {}) {
    const api = makeApi();
    mounted = mount(AgentsTab, {
      target: document.body,
      props: { active: true, context: { session: demoSession, subagents: roster, ...extra }, api },
    });
    flushSync();
    return api;
  }

  async function settle() {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    flushSync();
  }

  it('offers the same items as a pill in the chat', () => {
    renderTab({ supported: true, items: [liveWorker, doneWorker] }, { onCompareSubagents: vi.fn() });
    rightClick(row('sub-1'));
    expect(menuLabels()).toEqual(['Open stream', 'Steer…', 'Compare…', 'Copy output', '—', 'Stop']);
    expect(menuItemById('stop')!.classList.contains('iris-context-danger')).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    rightClick(row('sub-2'));
    expect(menuLabels()).toEqual(['Open stream', 'Compare…', 'Copy output']);
  });

  it('opens the worker and puts the cursor in its steer field', async () => {
    const api = renderTab({ supported: true, items: [liveWorker, doneWorker] });
    rightClick(row('sub-1'));
    chooseMenuItem('steer');
    await settle();
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Steer worker"]')!;
    expect(field).not.toBeNull();
    expect(document.activeElement).toBe(field);
    expect(api.steer).not.toHaveBeenCalled();
    expect(api.stop).not.toHaveBeenCalled();
  });

  it('stops the worker through the same request as the Stop button', async () => {
    const api = renderTab({ supported: true, items: [liveWorker, doneWorker] });
    rightClick(row('sub-1'));
    chooseMenuItem('stop');
    await settle();
    expect(api.stop).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'sess-1', 'sub-1');
    expect(subagentInspection.command).toBeNull();
  });

  it('compares the worker with the next one', () => {
    const onCompareSubagents = vi.fn();
    renderTab({ supported: true, items: [liveWorker, doneWorker] }, { onCompareSubagents });
    rightClick(row('sub-2'));
    chooseMenuItem('compare');
    expect(onCompareSubagents).toHaveBeenCalledExactlyOnceWith('sub-2', 'sub-1');
  });

  it('shows Steer and Stop off, with the reason, without the session connection', () => {
    const api = renderTab({ supported: false, items: [liveWorker] });
    rightClick(row('sub-1'));
    for (const id of ['steer', 'stop']) {
      expect(menuItemById(id)!.disabled).toBe(true);
      expect(menuItemById(id)!.title).toBe(SUBAGENT_NEEDS_SESSION_CONNECTION);
    }
    expect(api.stop).not.toHaveBeenCalled();
  });
});
