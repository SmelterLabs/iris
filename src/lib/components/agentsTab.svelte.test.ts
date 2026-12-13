// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('toggles the shared inspected sub-agent from a row and never shows a detail view', () => {
    render({ subagents: twoWorkers() });

    row('sub-a').click();
    flushSync();
    expect(subagentInspection.inspectedId).toBe('sub-a');
    expect(row('sub-a').getAttribute('aria-pressed')).toBe('true');
    // The roster stays: the worker is shown by the stream pane beside the chat.
    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(2);
    expect(document.querySelector('input')).toBeNull();

    row('sub-b').click();
    flushSync();
    expect(subagentInspection.inspectedId).toBe('sub-b');
    expect(row('sub-a').getAttribute('aria-pressed')).toBe('false');

    row('sub-b').click();
    flushSync();
    expect(subagentInspection.inspectedId).toBeNull();
  });

  it('marks the sub-agent inspected from another surface', () => {
    render({ subagents: twoWorkers() });
    subagentInspection.select('sub-b');
    flushSync();
    expect(row('sub-b').getAttribute('aria-pressed')).toBe('true');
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
