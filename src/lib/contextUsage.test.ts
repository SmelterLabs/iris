import { describe, expect, it } from 'vitest';
import {
  CONTEXT_AMBER_PERCENT,
  CONTEXT_RED_PERCENT,
  CONTEXT_UNAVAILABLE,
  contextLevel,
  contextPercent,
  describeContextUsage,
} from './contextUsage';
import { BRIDGE_PLUGIN, toSessionMetricsView, type SessionMetricsView } from './statusBar';
import type { SessionMetrics } from './types';

const NOW = 1_700_000_000_000;

function metrics(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    bridgeAvailable: true,
    source: 'last_turn',
    capturedAt: NOW / 1000 - 5,
    gatewayNow: NOW / 1000,
    model: 'alpha-large',
    provider: 'provider-alpha',
    tokenScope: 'turn',
    tokens: {
      input: 1200,
      prompt: 76800,
      output: 640,
      cacheRead: 72000,
      cacheWrite: 2800,
      reasoning: 120,
      total: 77440,
      apiCalls: 2,
    },
    context: { used: 76_800, max: 400_000, estimated: false, maxDefaulted: false, compressions: 0 },
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    ...overrides,
  };
}

function view(overrides: Partial<SessionMetrics> = {}): SessionMetricsView {
  return toSessionMetricsView(metrics(overrides), NOW);
}

function context(used: number, max = 200_000, extra: Partial<NonNullable<SessionMetrics['context']>> = {}) {
  return view({ context: { used, max, estimated: false, maxDefaulted: false, compressions: 0, ...extra } });
}

const describeFor = (m: SessionMetricsView | null, sessionModel: string | null = null) =>
  describeContextUsage({ metrics: m, lastUsage: null, sessionModel });

describe('context percent', () => {
  it('is a whole percentage clamped to 0–100', () => {
    expect(contextPercent(84_000, 200_000)).toBe(42);
    expect(contextPercent(0, 200_000)).toBe(0);
    expect(contextPercent(250_000, 200_000)).toBe(100);
    expect(contextPercent(1, 200_000)).toBe(0);
  });

  it('does not exist without a usable limit', () => {
    expect(contextPercent(10, 0)).toBeNull();
    expect(contextPercent(10, Number.NaN)).toBeNull();
    expect(contextPercent(-1, 100)).toBeNull();
  });
});

describe('context level', () => {
  it('names its two thresholds once', () => {
    expect(CONTEXT_AMBER_PERCENT).toBe(50);
    expect(CONTEXT_RED_PERCENT).toBe(80);
  });

  it('is green below 50%, amber from 50% and red from 80%', () => {
    expect(contextLevel(0)).toBe('ok');
    expect(contextLevel(49)).toBe('ok');
    expect(contextLevel(50)).toBe('warn');
    expect(contextLevel(79)).toBe('warn');
    expect(contextLevel(80)).toBe('danger');
    expect(contextLevel(100)).toBe('danger');
    expect(contextLevel(null)).toBe('unknown');
  });
});

describe('context usage', () => {
  it('gives the percent, the tokens against the window, what is left and the model', () => {
    const usage = describeFor(view());
    expect(usage.level).toBe('ok');
    expect(usage.percent).toBe(19);
    expect(usage.headline).toBe('19% used');
    expect(usage.rows).toEqual([
      { label: 'In context', value: '76.8k of 400k tokens', exact: '76,800 of 400,000 tokens' },
      { label: 'Remaining', value: '323k tokens', exact: '323,200 tokens' },
      { label: 'Window of', value: 'Alpha Large' },
    ]);
    expect(usage.notes).toEqual([
      'Last turn: input 1,200 · output 640 · cached 72,000 · cache write 2,800 · reasoning 120',
    ]);
    expect(usage.accessibleName).toBe(
      'Context window: 19% used, 76.8k of 400k tokens, 323k remaining, Alpha Large',
    );
    expect(usage.summary).toBe('19% (76.8k of 400k tokens)');
  });

  it('colours by the percent it shows', () => {
    const at = (percent: number) => describeFor(context(percent * 2000));
    expect([49, 50, 79, 80, 100].map((p) => at(p).level)).toEqual(['ok', 'warn', 'warn', 'danger', 'danger']);
    expect([49, 50, 79, 80, 100].map((p) => at(p).headline)).toEqual([
      '49% used', '50% used', '79% used', '80% used', '100% used',
    ]);
    // Known and empty is 0%, not "not known".
    expect(at(0).percent).toBe(0);
    expect(at(0).level).toBe('ok');
  });

  it('marks an estimated size and a defaulted window as approximate', () => {
    const estimated = describeFor(context(150_000, 200_000, { estimated: true, compressions: 2 }));
    expect(estimated.headline).toBe('~75% used');
    expect(estimated.rows[0].value).toBe('~150k of 200k tokens');
    expect(estimated.notes.join('\n')).toContain('gateway’s estimate');
    expect(estimated.notes).toContain('Compressed 2 times.');

    const defaulted = describeFor(context(64_000, 256_000, { maxDefaulted: true }));
    expect(defaulted.headline).toBe('~25% used');
    // The size itself is exact; only the limit, and so the percent, is not.
    expect(defaulted.rows[0].value).toBe('64k of 256k tokens');
    expect(defaulted.notes.join('\n')).toContain('No context window is declared for this model');
  });

  it('draws a full red ring and gives the real figures above the limit', () => {
    const usage = describeFor(context(110_012, 64_000));
    expect(usage.percent).toBe(100);
    expect(usage.level).toBe('danger');
    expect(usage.headline).toBe('172% used');
    expect(usage.rows[0].exact).toBe('110,012 of 64,000 tokens');
    expect(usage.rows[1].value).toBe('none, 46k over');
    expect(usage.notes).toContain('The provider counted more tokens than this limit.');
  });

  it('says so while the figures are read from a running turn', () => {
    expect(describeFor(view({ source: 'live' })).notes).toContain('Updating during this turn.');
  });

  it('names both models when another one served the last turn', () => {
    const usage = describeFor(view(), 'alpha-small');
    expect(usage.rows.at(-1)).toEqual({ label: 'Window of', value: 'Alpha Large' });
    expect(usage.notes[0]).toBe(
      'This session is set to Alpha Small. The figures are from Alpha Large, which served the last turn, and update after the next one.',
    );
    // The same model under a routing prefix is the same model.
    expect(describeFor(view(), 'provider-alpha/alpha-large').notes.join('\n')).not.toContain('is set to');
  });

  it('is not known before anything has loaded: no zero, no number', () => {
    const usage = describeFor(null, 'alpha-large');
    expect(usage.level).toBe('unknown');
    expect(usage.percent).toBeNull();
    expect(usage.headline).toBe(CONTEXT_UNAVAILABLE);
    expect(usage.rows).toEqual([{ label: 'Model', value: 'Alpha Large' }]);
    expect(usage.accessibleName).toMatch(/^Context window: usage is not available yet\./);
    expect(usage.accessibleName).not.toMatch(/\d%/);
    expect(usage.summary).toBe('—');
  });

  it('names the plugin when the gateway does not report usage', () => {
    const usage = describeContextUsage({
      metrics: view({ bridgeAvailable: false, source: 'none', model: null, context: null }),
      lastUsage: { input_tokens: 900, output_tokens: 50, cache_read_tokens: 700 },
      sessionModel: 'alpha-small',
    });
    expect(usage.percent).toBeNull();
    expect(usage.notes[0]).toContain(BRIDGE_PLUGIN);
    // The stock gateway's own totals are still listed, labelled as what they are.
    expect(usage.notes).toContain('Last turn: prompt 900 · output 50 · cached 700');
  });

  it('is not known when the gateway has no size or no window for the session', () => {
    const stored = describeFor(view({ source: 'stored', context: null, tokenScope: 'session' }));
    expect(stored.percent).toBeNull();
    expect(stored.notes[0]).toBe('Known after the next turn in this session.');
    expect(stored.notes.join('\n')).toContain('Whole session:');
    expect(describeFor(context(1000, 0)).percent).toBeNull();
    expect(describeFor(context(1000, 0)).headline).toBe(CONTEXT_UNAVAILABLE);
  });
});
