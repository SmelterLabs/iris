import { describe, expect, it } from 'vitest';
import {
  buildEarlierTranscript,
  clearedDividerLabel,
  describeClearContext,
  describeContextRing,
  RING_MIN_STAGE_WIDTH,
  ringFitsStage,
} from './contextRing';
import { CONTEXT_DANGER_PERCENT, CONTEXT_WARN_PERCENT, type SessionMetricsView } from './statusBar';
import type { ContextHistory } from './types';

function metrics(
  context: Partial<NonNullable<SessionMetricsView['context']>> | null,
  over: Partial<SessionMetricsView> = {},
): SessionMetricsView {
  return {
    bridgeAvailable: true,
    source: 'last_turn',
    capturedAt: null,
    gatewayNow: null,
    model: 'alpha-large',
    provider: 'provider-alpha',
    tokenScope: 'turn',
    tokens: {
      input: null, prompt: null, output: null, cacheRead: null, cacheWrite: null,
      reasoning: null, total: null, apiCalls: null,
    },
    context: context
      ? { used: 0, max: 400_000, estimated: false, maxDefaulted: false, compressions: 0, ...context }
      : null,
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    fetchedAtMs: 0,
    cacheWarmUntilMs: null,
    ...over,
  } as SessionMetricsView;
}

describe('describeContextRing', () => {
  it('shows the share in use with tokens out of the window', () => {
    const ring = describeContextRing(metrics({ used: 76_800, max: 400_000 }));
    expect(ring.known).toBe(true);
    expect(ring.percent).toBe(19);
    expect(ring.tone).toBe('calm');
    expect(ring.tooltip).toBe('Context window: 19% used\n76.8k of 400k tokens');
    expect(ring.label).toBe('Context window: 19% used, 76.8k of 400k tokens');
    expect(ring.details[0]).toBe('76,800 of 400,000 tokens');
  });

  it('turns amber and red at the thresholds of the status bar', () => {
    const at = (percent: number) => describeContextRing(metrics({ used: percent * 1000, max: 100_000 })).tone;
    expect(at(CONTEXT_WARN_PERCENT - 1)).toBe('calm');
    expect(at(CONTEXT_WARN_PERCENT)).toBe('warn');
    expect(at(CONTEXT_DANGER_PERCENT - 1)).toBe('warn');
    expect(at(CONTEXT_DANGER_PERCENT)).toBe('danger');
    expect(at(100)).toBe('danger');
  });

  it('never draws more than a full ring', () => {
    const ring = describeContextRing(metrics({ used: 450_000, max: 400_000 }));
    expect(ring.percent).toBe(100);
    expect(ring.tone).toBe('danger');
  });

  it('marks an estimate, and names compressions', () => {
    const ring = describeContextRing(metrics({ used: 50_000, max: 200_000, estimated: true, compressions: 2 }));
    expect(ring.percentText).toBe('~25%');
    expect(ring.tokensText).toBe('~50k of 200k');
    expect(ring.details).toContain('Compressed 2 times.');
  });

  it('is unknown, never 0%, before the first figures', () => {
    for (const unknown of [null, metrics(null), metrics({ used: 10, max: 0 })]) {
      const ring = describeContextRing(unknown);
      expect(ring.known).toBe(false);
      expect(ring.percent).toBeNull();
      expect(ring.tone).toBe('unknown');
      expect(ring.tooltip).not.toMatch(/\d%/);
      expect(ring.label).toContain('not known yet');
    }
  });

  it('says what is missing on a gateway that does not report context', () => {
    const ring = describeContextRing(metrics(null, { bridgeAvailable: false }));
    expect(ring.known).toBe(false);
    expect(ring.tooltip).toContain('Not reported by this gateway');
    expect(ring.tooltip).toContain('iris-gateway-bridge');
  });

  it('a real 0% is known', () => {
    const ring = describeContextRing(metrics({ used: 0, max: 200_000 }));
    expect(ring.known).toBe(true);
    expect(ring.percent).toBe(0);
  });
});

describe('ringFitsStage', () => {
  it('hides the ring only in a measured, narrow stage', () => {
    expect(ringFitsStage(0)).toBe(true);
    expect(ringFitsStage(RING_MIN_STAGE_WIDTH)).toBe(true);
    expect(ringFitsStage(RING_MIN_STAGE_WIDTH - 1)).toBe(false);
    expect(ringFitsStage(1200)).toBe(true);
  });
});

const history = (over: Partial<ContextHistory> = {}): ContextHistory => ({
  sessionId: 'session-1',
  supported: true,
  reason: null,
  segments: [],
  truncated: false,
  ...over,
});

describe('describeClearContext', () => {
  const base = { localOnly: false, running: false, history: history() };

  it('is available for an idle session the gateway can clear', () => {
    expect(describeClearContext(base)).toEqual({ available: true, reason: null });
  });

  it('is not available while a turn is running', () => {
    const state = describeClearContext({ ...base, running: true });
    expect(state.available).toBe(false);
    expect(state.reason).toContain('running turn');
  });

  it('explains each reason a gateway cannot clear', () => {
    const reason = (code: string) =>
      describeClearContext({ ...base, history: history({ supported: false, reason: code }) }).reason;
    expect(reason('not_session_connection')).toContain('session connection');
    expect(reason('plugin_missing')).toContain('iris-gateway-bridge');
    expect(reason('not_resettable')).toContain('HTTP API');
    expect(reason('store_unavailable')).toContain('history');
    expect(reason('something_new')).toContain('cannot clear');
  });

  it('waits for the gateway, and has nothing to clear in an unsent session', () => {
    expect(describeClearContext({ ...base, history: null }).reason).toContain('Checking');
    expect(describeClearContext({ ...base, history: null, historyFailed: true }).reason).toContain('history');
    expect(describeClearContext({ ...base, localOnly: true }).reason).toContain('Nothing to clear');
  });

  it('names the missing support before the running turn', () => {
    const state = describeClearContext({
      ...base,
      running: true,
      history: history({ supported: false, reason: 'plugin_missing' }),
    });
    expect(state.reason).toContain('iris-gateway-bridge');
  });
});

describe('clearedDividerLabel', () => {
  it('carries the time when the gateway recorded one', () => {
    expect(clearedDividerLabel(null)).toBe('Context cleared');
    expect(clearedDividerLabel(0)).toBe('Context cleared');
    expect(clearedDividerLabel(Date.now() / 1000)).toMatch(/^Context cleared · \d/);
    // Another day: the date comes before the time.
    expect(clearedDividerLabel(1_700_000_000)).toMatch(/^Context cleared · .+, .+/);
  });
});

describe('buildEarlierTranscript', () => {
  const segments = [
    {
      segmentId: 'session-1',
      clearedAt: 100,
      messages: [
        { id: 1, role: 'user', content: 'first question' },
        { id: 2, role: 'assistant', content: 'first answer' },
        { id: 3, role: 'user', content: 'second question' },
        { id: 4, role: 'assistant', content: 'second answer' },
      ],
    },
    {
      segmentId: 'segment-2',
      clearedAt: 200,
      messages: [
        { id: 5, role: 'user', content: 'third question' },
        { id: 6, role: 'assistant', content: 'third answer' },
      ],
    },
  ];

  it('is empty without cleared messages', () => {
    expect(buildEarlierTranscript(null).turns).toEqual([]);
    expect(buildEarlierTranscript(history()).turns).toEqual([]);
    expect(buildEarlierTranscript(history({ supported: false, segments })).turns).toEqual([]);
  });

  it('puts one divider after the last turn of each cleared stretch', () => {
    const earlier = buildEarlierTranscript(history({ segments, truncated: true }));
    expect(earlier.turns).toHaveLength(3);
    const ids = earlier.turns.map((turn) => turn.id);
    expect([...earlier.dividerAfter.entries()]).toEqual([
      [ids[1], 100],
      [ids[2], 200],
    ]);
    expect([...earlier.ids]).toEqual(ids);
    expect(earlier.truncated).toBe(true);
  });

  it('never repeats a turn the current transcript still shows', () => {
    const all = buildEarlierTranscript(history({ segments }));
    const overlapping = new Set([all.turns[2].id]);
    const earlier = buildEarlierTranscript(history({ segments }), overlapping);
    expect(earlier.turns.map((turn) => turn.id)).toEqual(all.turns.slice(0, 2).map((turn) => turn.id));
    expect(earlier.dividerAfter.size).toBe(1);
  });
});
