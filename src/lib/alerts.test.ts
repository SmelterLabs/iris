import { describe, expect, it } from 'vitest';
import { LONG_WORK_MS, firstLine, parseMutedAlerts, workAlert } from './alerts.svelte';
import { createInitialRunState } from './runs';
import type { ActiveRunState } from './types';

function ended(ranMs: number, extra: Partial<ActiveRunState> = {}): ActiveRunState {
  const run = createInitialRunState({ runId: 'r', agentId: 'a', sessionId: 's', userText: 'Go', nowMs: 1000 });
  return { ...run, status: 'completed', content: 'All done.', endedAt: 1000 + ranMs, ...extra };
}

describe('workAlert', () => {
  it('announces long work with the agent and the first line of its answer', () => {
    const parts: ActiveRunState['parts'] = [
      { kind: 'text', id: '1', text: 'Looking at the files first.' },
      { kind: 'tool', id: '2' },
      { kind: 'text', id: '3', text: '\n## **Report** is ready\n\nDetails follow.' },
    ];
    expect(workAlert(ended(LONG_WORK_MS, { parts }), 'Alpha')).toEqual({
      kind: 'finished', title: 'Finished · Alpha', body: 'Report is ready',
    });
  });

  it('stays quiet for a short reply and for work the user stopped', () => {
    expect(workAlert(ended(LONG_WORK_MS - 1), 'Alpha')).toBeNull();
    expect(workAlert(ended(LONG_WORK_MS * 2, { status: 'cancelled' }), 'Alpha')).toBeNull();
    expect(workAlert(ended(LONG_WORK_MS * 2, { status: 'running' }), 'Alpha')).toBeNull();
  });

  it('announces every failure, however short, with the reason', () => {
    for (const status of ['failed', 'interrupted'] as const) {
      expect(workAlert(ended(5, { status, error: 'Rate limit reached.\nat line 3' }), 'Alpha')).toEqual({
        kind: 'failed', title: 'Failed · Alpha', body: 'Rate limit reached.',
      });
    }
  });
});

it('reads the first line with words, without Markdown marks', () => {
  expect(firstLine('```\n---\n- see [the plan](https://example.com) and `a_file`')).toBe('see the plan and a_file');
  expect(firstLine('2026 was fine')).toBe('2026 was fine');
  expect(firstLine('x'.repeat(500))).toHaveLength(200);
  expect(firstLine(null)).toBe('');
});

it('keeps only the kinds it knows', () => {
  expect(parseMutedAlerts(['failed', 'later', 'waiting'])).toEqual(['waiting', 'failed']);
  expect(parseMutedAlerts('failed')).toEqual([]);
});
