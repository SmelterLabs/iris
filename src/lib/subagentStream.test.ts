import { describe, expect, it } from 'vitest';
import type { SubagentState } from './subagents';
import { buildSubagentStream, layoutSubagentStage, STREAM_PANE_WIDTH } from './subagentStream';
import type { PersistedMessage } from './types';

const NOW = 1_800_000_000_000;

function worker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-a',
    depth: 0,
    goal: 'Audit the reconnect logic',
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

const stored: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'Audit the reconnect logic in /workspace/demo-app', timestamp: 100 },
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
  { id: 3, role: 'tool', tool_call_id: 'call-1', content: '{"output":"42 lines"}', timestamp: 103 },
  { id: 4, role: 'assistant', content: '**Done.** The backoff is capped.', timestamp: 105 },
];

describe('buildSubagentStream', () => {
  it('reads the task, reasoning, steps and answer of a finished worker from its transcript', () => {
    const view = buildSubagentStream(
      worker({ status: 'completed', live: false, toolCount: 1, summary: 'Short summary' }),
      stored,
    );
    expect(view.task).toBe('Audit the reconnect logic in /workspace/demo-app');
    expect(view.reasoning).toBe('Start with the transport module.');
    expect(view.output).toBe('**Done.** The backoff is capped.');
    expect(view.steps).toHaveLength(1);
    expect(view.steps[0]).toMatchObject({ name: 'read_file', state: 'done', durationSec: 2 });
    expect(view.steps[0].args).toContain('src/transport.ts');
    expect(view.steps[0].result).toContain('42 lines');
  });

  it('falls back to the roster row when there is no transcript', () => {
    const view = buildSubagentStream(
      worker({
        toolCount: 2,
        lastThinking: 'Checking the retry cap',
        recentTools: [
          { tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 },
          { tool: 'search_files', preview: 'backoff\n  cap', at: NOW - 1000 },
        ],
      }),
      null,
    );
    expect(view.task).toBe('Audit the reconnect logic');
    expect(view.reasoning).toBe('Checking the retry cap');
    expect(view.output).toBe('');
    expect(view.steps.map((step) => [step.name, step.state, step.summary])).toEqual([
      ['read_file', 'done', 'src/transport.ts'],
      ['search_files', 'running', 'backoff cap'],
    ]);
  });

  it('adds the steps a running worker has made since the transcript was read', () => {
    const view = buildSubagentStream(
      worker({
        toolCount: 2,
        recentTools: [
          { tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 },
          { tool: 'terminal', preview: 'pnpm test', at: NOW - 500 },
        ],
      }),
      stored.slice(0, 3),
    );
    expect(view.steps.map((step) => [step.name, step.state])).toEqual([
      ['read_file', 'done'],
      ['terminal', 'running'],
    ]);
    // No answer is shown while the worker runs.
    expect(view.output).toBe('');
  });

  it('shows a stored call without a result as running only while its worker runs', () => {
    const open = stored.slice(0, 2);
    expect(buildSubagentStream(worker({ toolCount: 1 }), open).steps[0].state).toBe('running');
    expect(
      buildSubagentStream(worker({ status: 'interrupted', live: false, toolCount: 1 }), open).steps[0]
        .state,
    ).toBe('unknown');
  });

  it('gives every step its own id when a call id is used again in a later turn', () => {
    const again: PersistedMessage[] = [
      ...stored,
      { id: 5, role: 'user', content: 'Check the cap as well', timestamp: 110 },
      {
        id: 6,
        role: 'assistant',
        content: '',
        timestamp: 111,
        tool_calls: [
          { id: 'call-1', function: { name: 'search_files', arguments: '{"pattern":"cap"}' } },
        ],
      },
      { id: 7, role: 'tool', tool_call_id: 'call-1', content: '{"output":"2 matches"}', timestamp: 112 },
    ];
    const view = buildSubagentStream(worker({ status: 'completed', live: false, toolCount: 2 }), again);
    expect(view.steps.map((step) => step.name)).toEqual(['read_file', 'search_files']);
    expect(new Set(view.steps.map((step) => step.id)).size).toBe(2);
  });

  it('shows the summary of a finished worker whose transcript has no answer', () => {
    const view = buildSubagentStream(
      worker({ status: 'completed', live: false, summary: ' Verification is the constraint. ' }),
      null,
    );
    expect(view.output).toBe('Verification is the constraint.');
    expect(view.steps).toEqual([]);
  });
});

describe('layoutSubagentStage', () => {
  it('reserves nothing while the stream pane is closed', () => {
    expect(layoutSubagentStage(1400, false)).toEqual({
      streamWidth: STREAM_PANE_WIDTH,
      agentPaneShift: 0,
      autoTuck: false,
      transcriptInset: 0,
    });
  });

  it('glides the agent pane left and moves the transcript aside on a wide stage', () => {
    const layout = layoutSubagentStage(1400, true);
    expect(layout.streamWidth).toBe(STREAM_PANE_WIDTH);
    expect(layout.agentPaneShift).toBe(STREAM_PANE_WIDTH + 10);
    expect(layout.autoTuck).toBe(false);
    expect(layout.transcriptInset).toBe(STREAM_PANE_WIDTH + 16);
  });

  it('tucks the agent pane when the stage cannot hold both panes beside the transcript', () => {
    const layout = layoutSubagentStage(900, true);
    expect(layout.autoTuck).toBe(true);
    expect(layout.agentPaneShift).toBeGreaterThan(0);
    // The transcript still has room beside the stream pane alone.
    expect(layout.transcriptInset).toBeGreaterThan(0);
  });

  it('lays the stream pane over the transcript, no wider than the stage, when it is very narrow', () => {
    const layout = layoutSubagentStage(360, true);
    expect(layout.streamWidth).toBe(328);
    expect(layout.autoTuck).toBe(true);
    expect(layout.transcriptInset).toBe(0);
  });

  it('treats a stage that has not been measured as wide', () => {
    const layout = layoutSubagentStage(0, true);
    expect(layout.streamWidth).toBe(STREAM_PANE_WIDTH);
    expect(layout.autoTuck).toBe(false);
  });
});
