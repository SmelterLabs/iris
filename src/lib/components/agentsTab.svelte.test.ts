// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuItemById, menuLabels, rightClick } from '../contextMenus/menuTestKit';
import { SUBAGENT_NEEDS_SESSION_CONNECTION } from '../contextMenus/subagents';
import type { RightRailContext } from '../rightRailTabs';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentState } from '../subagents';
import type { SessionSummary } from '../types';
import AgentsTab from './AgentsTab.svelte';

let mounted: Record<string, unknown> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  subagentInspection.clear();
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

function worker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-a',
    depth: 0,
    goal: 'Audit transport reconnect logic',
    model: 'anthropic/claude-opus-5-5',
    status: 'running',
    live: true,
    acceptingSteer: true,
    toolCount: 2,
    lastTool: 'read_file',
    lastToolPreview: 'src/transport.ts',
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: Date.now() - 5000,
    updatedAt: Date.now(),
    ...overrides,
  };
}

const twoWorkers = (): SessionSubagentRoster => ({
  supported: true,
  items: [
    worker(),
    worker({
      subagentId: 'sub-b',
      goal: 'Check test coverage',
      model: 'gemini-4-neon',
      status: 'completed',
      live: false,
      acceptingSteer: false,
      summary: 'Coverage looks solid.',
      durationSeconds: 12,
    }),
  ],
});

function render(context: Partial<RightRailContext>) {
  mounted = mount(AgentsTab, {
    target: document.body,
    props: { active: true, context: { session: demoSession, ...context } as RightRailContext },
  });
  flushSync();
}

const row = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-rail-subagent="${id}"]`)!;

describe('AgentsTab', () => {
  it('shows a native-connection notice on legacy HTTP API hosts', () => {
    render({ subagents: { supported: false, items: [] } });
    expect(document.body.textContent).toContain('Native session connection required');
  });

  it('lists every sub-agent of the chat with a count line', () => {
    render({ subagents: twoWorkers() });
    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(2);
    expect(document.body.textContent).toContain('2 workers · 1 working · 1 returned');
    expect(row('sub-a').textContent).toContain('Opus 5.5');
    expect(row('sub-b').textContent).toContain('Returned');
  });

  it('replaces just the roster with one stream and returns focus on Escape', () => {
    render({ subagents: twoWorkers() });
    const tasks = document.querySelector('[data-background-tasks]');
    row('sub-a').click();
    flushSync();
    expect(row('sub-a')).toBeNull();
    expect(document.activeElement).toBe(document.querySelector('[data-stream-close]'));
    expect(document.querySelector('[data-background-tasks]')).toBe(tasks);
    subagentInspection.select('sub-b');
    flushSync();
    expect(document.querySelectorAll('[data-stream-pane]')).toHaveLength(1);
    expect(document.querySelector('[data-stream-worker="sub-b"]')).toBeTruthy();
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    expect(subagentInspection.inspectedId).toBeNull();
    expect(document.activeElement).toBe(row('sub-b'));
    expect(document.querySelector('[data-background-tasks]')).toBe(tasks);
  });

  it('shows the background tasks section under the roster, also without an open chat', () => {
    render({ subagents: twoWorkers() });
    const section = document.querySelector<HTMLElement>('[data-agents-tab] [data-background-tasks]')!;
    expect(section.dataset.taskScope).toBe('chat');
    expect(section.textContent).toContain('This chat');
    expect(section.textContent).toContain('All profiles');
    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(2);

    unmount(mounted!);
    mounted = null;
    document.body.innerHTML = '';
    render({ session: null });
    expect(document.body.textContent).toContain('Select a chat to see its delegated sub-agents.');
    expect(
      document.querySelector<HTMLElement>('[data-background-tasks]')!.dataset.taskScope,
    ).toBe('all');
  });

  it('offers Refresh, and Compare from two sub-agents up', () => {
    const onRefreshSubagents = vi.fn();
    const onCompareSubagents = vi.fn();
    render({ subagents: twoWorkers(), onRefreshSubagents, onCompareSubagents });

    document.querySelector<HTMLButtonElement>('[data-rail-refresh-subagents]')!.click();
    expect(onRefreshSubagents).toHaveBeenCalledTimes(1);
    document.querySelector<HTMLButtonElement>('[data-rail-compare-subagents]')!.click();
    expect(onCompareSubagents).toHaveBeenCalledWith('sub-a', 'sub-b');
  });
});

describe('right-click on a sub-agent row', () => {
  it('offers the same items as a pill in the chat', () => {
    render({ subagents: twoWorkers(), onCompareSubagents: vi.fn() });
    rightClick(row('sub-a'));
    expect(menuLabels()).toEqual(['Open stream', 'Steer…', 'Compare…', 'Copy output', '—', 'Stop']);
    expect(menuItemById('stop')!.classList.contains('iris-context-danger')).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    rightClick(row('sub-b'));
    expect(menuLabels()).toEqual(['Open stream', 'Compare…', 'Copy output']);
  });

  it('opens the stream of the sub-agent', () => {
    render({ subagents: twoWorkers() });
    rightClick(row('sub-b'));
    chooseMenuItem('open-stream');
    expect(subagentInspection.inspectedId).toBe('sub-b');
    expect(subagentInspection.command).toBeNull();
  });

  it('inspects the sub-agent and leaves Steer or Stop to the stream pane', () => {
    render({ subagents: twoWorkers() });
    rightClick(row('sub-a'));
    chooseMenuItem('steer');
    expect(subagentInspection.inspectedId).toBe('sub-a');
    expect(subagentInspection.command).toBeNull();
    expect(document.querySelector('[data-stream-steer]')).toBeTruthy();
    subagentInspection.clear();
    flushSync();

    rightClick(row('sub-a'));
    chooseMenuItem('stop');
    expect(subagentInspection.command).toBeNull();
    expect(document.querySelector('[data-stream-stop]')).toBeTruthy();
  });

  it('compares the sub-agent with the next one', () => {
    const onCompareSubagents = vi.fn();
    render({ subagents: twoWorkers(), onCompareSubagents });
    rightClick(row('sub-b'));
    chooseMenuItem('compare');
    expect(onCompareSubagents).toHaveBeenCalledExactlyOnceWith('sub-b', 'sub-a');
  });

  it('shows Steer and Stop off, with the reason, without the session connection', () => {
    render({ subagents: { supported: false, items: [worker()] } });
    rightClick(row('sub-a'));
    for (const id of ['steer', 'stop']) {
      expect(menuItemById(id)!.getAttribute('aria-disabled')).toBe('true');
      expect(menuItemById(id)!.title).toBe(SUBAGENT_NEEDS_SESSION_CONNECTION);
    }
    expect(subagentInspection.command).toBeNull();
  });
});
