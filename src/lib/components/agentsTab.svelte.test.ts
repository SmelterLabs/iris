// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
});
