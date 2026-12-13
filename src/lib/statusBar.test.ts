import { describe, expect, it } from 'vitest';
import {
  BRIDGE_PLUGIN,
  COLLAPSE_STEPS,
  DASH,
  cacheNextChangeDelayMs,
  cacheState,
  cacheTimeLeftLabel,
  commitsBehindLabel,
  contextPercent,
  contextTone,
  describeBehind,
  describeCache,
  describeContext,
  describeHermesVersion,
  describeRate,
  describeTurnTokens,
  describeUpdate,
  describeVersion,
  formatCompactTokens,
  formatRate,
  formatSeconds,
  HIDEABLE_STATUS_ITEMS,
  parseHiddenStatusItems,
  toggleHiddenStatusItem,
  usageFiguresText,
  mergeSessionMetrics,
  resolveSegmentModes,
  segmentWidth,
  toSessionMetricsView,
  updateAvailable,
  type SessionMetricsView,
  type StatusSegment,
} from './statusBar';
import type { DeployStatus, SessionMetrics, TurnRate } from './types';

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
      prompt: 84000,
      output: 640,
      cacheRead: 80000,
      cacheWrite: 2800,
      reasoning: 120,
      total: 84640,
      apiCalls: 2,
    },
    context: { used: 84000, max: 200000, estimated: false, maxDefaulted: false, compressions: 0 },
    cache: { warmUntil: NOW / 1000 + 270, tier: '5m', confidence: 'declared', reason: 'requested' },
    ...overrides,
  };
}

function view(overrides: Partial<SessionMetrics> = {}, fetchedAtMs = NOW): SessionMetricsView {
  return toSessionMetricsView(metrics(overrides), fetchedAtMs);
}

const ABSENT: SessionMetrics = {
  bridgeAvailable: false,
  source: 'none',
  capturedAt: null,
  gatewayNow: null,
  model: null,
  provider: null,
  tokenScope: 'turn',
  tokens: {
    input: null,
    prompt: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    reasoning: null,
    total: null,
    apiCalls: null,
  },
  context: null,
  cache: { warmUntil: null, tier: null, confidence: null, reason: null },
};

function deploy(overrides: Partial<DeployStatus> = {}): DeployStatus {
  return {
    runningBuildSha: 'aaaa1111bbbb',
    runningBuildDate: '2026-12-08T10:30:00Z',
    repoHeadSha: 'aaaa1111bbbb',
    repoHeadVersion: '0.4.2',
    commitsBehind: 0,
    runningExeModifiedSecs: 1_796_725_800,
    isDevMode: false,
    repoAvailable: true,
    appStale: false,
    uiOnlyStale: false,
    rustStale: false,
    binaryNewerOnDisk: false,
    pluginStale: false,
    gatewayNeedsRestart: false,
    localGatewayHostId: 'host-local',
    localGatewayOnline: true,
    localGatewayStatus: 'ok',
    buildingApp: false,
    restartingGateway: false,
    gatewayRestartStage: null,
    gatewayRestartElapsedSecs: null,
    buildStage: null,
    lastError: null,
    activeRuns: 0,
    ...overrides,
  };
}

describe('token formatting', () => {
  it('shortens counts the way a status bar needs', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(842)).toBe('842');
    expect(formatCompactTokens(1000)).toBe('1k');
    expect(formatCompactTokens(8449)).toBe('8.4k');
    expect(formatCompactTokens(84_000)).toBe('84k');
    expect(formatCompactTokens(200_000)).toBe('200k');
    expect(formatCompactTokens(999_999)).toBe('999k');
    expect(formatCompactTokens(1_000_000)).toBe('1M');
    expect(formatCompactTokens(1_250_000)).toBe('1.2M');
  });

  it('never rounds a count up past the next unit', () => {
    // 9,999 is not "10.0k" and 999,999 is not "1000k".
    expect(formatCompactTokens(9999)).toBe('9.9k');
    expect(formatCompactTokens(999_999)).toBe('999k');
  });

  it('shows a dash for a value that is not a count', () => {
    expect(formatCompactTokens(Number.NaN)).toBe(DASH);
    expect(formatCompactTokens(-1)).toBe(DASH);
  });

  it('formats durations', () => {
    expect(formatSeconds(800)).toBe('0.8s');
    expect(formatSeconds(12_400)).toBe('12s');
    expect(formatSeconds(65_000)).toBe('1m 05s');
  });
});

describe('context window', () => {
  it('computes a whole percentage clamped to 0–100', () => {
    expect(contextPercent(84_000, 200_000)).toBe(42);
    expect(contextPercent(0, 200_000)).toBe(0);
    expect(contextPercent(250_000, 200_000)).toBe(100);
    expect(contextPercent(1, 200_000)).toBe(0);
  });

  it('has no percentage without a usable limit', () => {
    expect(contextPercent(10, 0)).toBeNull();
    expect(contextPercent(10, Number.NaN)).toBeNull();
    expect(contextPercent(-1, 100)).toBeNull();
  });

  it('shifts tone as the limit approaches', () => {
    expect(contextTone(42)).toBe('normal');
    expect(contextTone(69)).toBe('normal');
    expect(contextTone(70)).toBe('warn');
    expect(contextTone(89)).toBe('warn');
    expect(contextTone(90)).toBe('danger');
    expect(contextTone(100)).toBe('danger');
  });

  it('shows a ring filled to the percentage, with the percentage beside it', () => {
    const segment = describeContext({ metrics: view(), lastUsage: null, sessionModel: null });
    expect(segment.icon).toBe('ring');
    expect(segment.text.trim()).toBe('42%');
    // The ring alone in a narrow window.
    expect(segment.compactText).toBe('');
    expect(segment.meter).toBe(42);
    expect(segment.tone).toBe('normal');
    expect(segment.tooltip).toContain('84,000 of 200,000 tokens (42%)');
    expect(segment.tooltip).toContain('Model: alpha-large');
    expect(segment.tooltip).toContain(
      'Last turn: input 1,200 · output 640 · cached 80,000 · cache write 2,800 · reasoning 120',
    );
  });

  it('marks an estimated size', () => {
    const segment = describeContext({
      metrics: view({ context: { used: 150_000, max: 200_000, estimated: true, maxDefaulted: false, compressions: 2 } }),
      lastUsage: null,
      sessionModel: null,
    });
    expect(segment.text.trim()).toBe('~75%');
    expect(segment.tone).toBe('warn');
    expect(segment.tooltip).toContain('~150,000 of 200,000 tokens (~75%)');
    expect(segment.tooltip).toContain('gateway’s estimate');
    expect(segment.tooltip).toContain('Compressed 2 times.');
  });

  it('says the size is the provider’s count when it is', () => {
    const segment = describeContext({ metrics: view(), lastUsage: null, sessionModel: null });
    expect(segment.text.trim()).toBe('42%');
    expect(segment.tooltip).toContain('84,000 of 200,000 tokens (42%)');
    expect(segment.tooltip).toContain('provider’s token count for the latest model request');
  });

  it('marks the percent approximate when the model’s window is the gateway’s default', () => {
    const segment = describeContext({
      metrics: view({ context: { used: 64_000, max: 256_000, estimated: false, maxDefaulted: true, compressions: 0 } }),
      lastUsage: null,
      sessionModel: null,
    });
    expect(segment.text.trim()).toBe('~25%');
    // The size itself is exact; only the limit, and so the percent, is not.
    expect(segment.tooltip).toContain('Context window: 64,000 of 256,000 tokens (~25%)');
    expect(segment.tooltip).toContain('No context window is declared for this model');
  });

  it('shows a full ring and says so when the provider counted more than the limit', () => {
    const segment = describeContext({
      metrics: view({ context: { used: 110_012, max: 64_000, estimated: false, maxDefaulted: false, compressions: 0 } }),
      lastUsage: null,
      sessionModel: null,
    });
    expect(segment.text.trim()).toBe('100%');
    expect(segment.meter).toBe(100);
    expect(segment.tone).toBe('danger');
    expect(segment.tooltip).toContain('110,012 of 64,000 tokens (172%)');
    expect(segment.tooltip).toContain('The provider counted more tokens than this limit.');
  });

  it('keeps the same width from 0% to 100%, so nothing beside it moves', () => {
    const at = (used: number) =>
      describeContext({
        metrics: view({ context: { used, max: 200_000, estimated: false, maxDefaulted: false, compressions: 0 } }),
        lastUsage: null,
        sessionModel: null,
      });
    const shown = [0, 2000, 84_000, 140_000, 180_000, 200_000].map(at);
    expect(shown.map((segment) => segment.text.trim())).toEqual(['0%', '1%', '42%', '70%', '90%', '100%']);
    expect(shown.map((segment) => segment.meter)).toEqual([0, 1, 42, 70, 90, 100]);
    expect(shown.map((segment) => segment.tone)).toEqual([
      'normal', 'normal', 'normal', 'warn', 'danger', 'danger',
    ]);
    expect(new Set(shown.map((segment) => segment.text.length))).toEqual(new Set([4]));
  });

  it('shows a dash and names the plugin when the gateway lacks it', () => {
    const segment = describeContext({
      metrics: toSessionMetricsView(ABSENT, NOW),
      lastUsage: { input_tokens: 900, output_tokens: 50, cache_read_tokens: 700 },
      sessionModel: 'alpha-small',
    });
    // An empty ring and a dash: nothing is drawn for a figure that is not known.
    expect(segment.icon).toBe('ring');
    expect(segment.text.trim()).toBe(DASH);
    expect(segment.meter).toBeNull();
    expect(segment.tone).toBe('dim');
    expect(segment.tooltip).toContain(BRIDGE_PLUGIN);
    expect(segment.tooltip).toContain('Model: alpha-small');
    // The stock gateway's own totals are still listed, labelled as what they are.
    expect(segment.tooltip).toContain('Last turn: prompt 900 · output 50 · cached 700');
  });

  it('shows a dash, not a number, when the plugin has no context size yet', () => {
    const segment = describeContext({
      metrics: view({ source: 'stored', context: null, tokenScope: 'session' }),
      lastUsage: null,
      sessionModel: null,
    });
    expect(segment.text.trim()).toBe(DASH);
    expect(segment.tooltip).toContain('after the next turn');
    expect(segment.tooltip).toContain('Whole session:');
  });

  it('shows a dash before anything has loaded', () => {
    expect(describeContext({ metrics: null, lastUsage: null, sessionModel: null }).text.trim()).toBe(DASH);
  });
});

describe('prompt cache', () => {
  it('is warm before the deadline, cold at it, and unknown without one', () => {
    expect(cacheState(NOW + 1, NOW)).toBe('warm');
    expect(cacheState(NOW, NOW)).toBe('cold');
    expect(cacheState(NOW - 1, NOW)).toBe('cold');
    expect(cacheState(0, NOW)).toBe('cold');
    expect(cacheState(null, NOW)).toBe('unknown');
    expect(cacheState(undefined, NOW)).toBe('unknown');
    expect(cacheState(Number.NaN, NOW)).toBe('unknown');
  });

  it('puts the gateway deadline on the local clock using the gateway’s own now', () => {
    // The gateway's clock runs 90 s ahead of this computer; the time left is still 270 s.
    const skewed = toSessionMetricsView(
      metrics({ gatewayNow: NOW / 1000 + 90, cache: { warmUntil: NOW / 1000 + 360, tier: '5m', confidence: null, reason: null } }),
      NOW,
    );
    expect(skewed.cacheWarmUntilMs).toBe(NOW + 270_000);
  });

  it('keeps certainly-cold and unknown apart', () => {
    const cold = view({ cache: { warmUntil: 0, tier: null, confidence: 'unknown', reason: 'compacted' } });
    expect(cold.cacheWarmUntilMs).toBe(0);
    const unknown = view({ cache: { warmUntil: null, tier: null, confidence: null, reason: null } });
    expect(unknown.cacheWarmUntilMs).toBeNull();
  });

  it('falls back to the raw deadline when the gateway did not report its clock', () => {
    const v = toSessionMetricsView(metrics({ gatewayNow: null }), NOW);
    expect(v.cacheWarmUntilMs).toBe(NOW + 270_000);
  });

  it('labels the time left in minutes, then seconds in the last minute', () => {
    expect(cacheTimeLeftLabel(3_900_000)).toBe('1h 5m');
    expect(cacheTimeLeftLabel(3_600_000)).toBe('1h');
    expect(cacheTimeLeftLabel(299_000)).toBe('4m');
    expect(cacheTimeLeftLabel(60_001)).toBe('1m');
    expect(cacheTimeLeftLabel(60_000)).toBe('60s');
    expect(cacheTimeLeftLabel(59_999)).toBe('60s');
    expect(cacheTimeLeftLabel(59_000)).toBe('59s');
    expect(cacheTimeLeftLabel(45_000)).toBe('45s');
    expect(cacheTimeLeftLabel(400)).toBe('1s');
    expect(cacheTimeLeftLabel(-5)).toBe('0s');
  });

  it('schedules the next redraw for when the label changes, and nothing when not warm', () => {
    // 4 m 30 s left reads "4m" until 3 m 59.999 s is reached.
    expect(cacheNextChangeDelayMs(NOW + 270_000, NOW)).toBe(30_001);
    // In the last minute the label changes every second.
    expect(cacheNextChangeDelayMs(NOW + 45_300, NOW)).toBe(300);
    expect(cacheNextChangeDelayMs(NOW + 45_000, NOW)).toBe(1000);
    // The last tick lands exactly on the deadline, where the state turns cold.
    expect(cacheNextChangeDelayMs(NOW + 300, NOW)).toBe(300);
    expect(cacheState(NOW + 300, NOW + 300)).toBe('cold');
    expect(cacheNextChangeDelayMs(NOW - 1, NOW)).toBeNull();
    expect(cacheNextChangeDelayMs(0, NOW)).toBeNull();
    expect(cacheNextChangeDelayMs(null, NOW)).toBeNull();
  });

  it('counts down through every label down to cold with one timer chain', () => {
    const warmUntil = NOW + 125_500;
    let now = NOW;
    const labels: string[] = [];
    for (let guard = 0; guard < 200; guard += 1) {
      const delay = cacheNextChangeDelayMs(warmUntil, now);
      if (delay === null) break;
      labels.push(cacheTimeLeftLabel(warmUntil - now));
      now += delay;
    }
    expect(cacheState(warmUntil, now)).toBe('cold');
    expect(labels.slice(0, 4)).toEqual(['2m', '1m', '60s', '59s']);
    expect(labels[labels.length - 1]).toBe('1s');
    // 2 minute labels and 60 second labels, each drawn exactly once: no wasted redraw.
    expect(labels.length).toBe(62);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('describes a warm cache with its countdown and last-turn tokens', () => {
    const segment = describeCache({ metrics: view(), lastUsage: null, sessionModel: null }, NOW);
    expect(segment.text).toBe('Cache warm · 4m');
    expect(segment.compactText).toBe('4m');
    expect(segment.tone).toBe('ok');
    expect(segment.icon).toBe('flame');
    expect(segment.tooltip).toContain('Prompt cache is warm until');
    expect(segment.tooltip).toContain('Cache lifetime: 5m (declared)');
    expect(segment.tooltip).toContain('Last turn: 80,000 cached tokens read, 2,800 written');
  });

  it('turns cold when the countdown reaches zero', () => {
    const v = view();
    const segment = describeCache({ metrics: v, lastUsage: null, sessionModel: null }, NOW + 270_000);
    expect(segment.text).toBe('Cache cold');
    expect(segment.tone).toBe('warn');
    expect(segment.icon).toBe('snowflake');
    expect(segment.tooltip).toContain('re-processes the whole prompt');
  });

  it('says so instead of guessing when the lifetime is unknown', () => {
    const noActivity = describeCache(
      {
        metrics: view({ cache: { warmUntil: null, tier: null, confidence: null, reason: 'no_cache_activity' } }),
        lastUsage: null,
        sessionModel: null,
      },
      NOW,
    );
    expect(noActivity.text).toBe(`Cache ${DASH}`);
    expect(noActivity.tone).toBe('dim');
    expect(noActivity.tooltip).toContain('may not cache prompts');

    const unknownLifetime = describeCache(
      {
        metrics: view({ cache: { warmUntil: null, tier: null, confidence: 'unknown', reason: 'unknown_route' } }),
        lastUsage: null,
        sessionModel: null,
      },
      NOW,
    );
    expect(unknownLifetime.text).toBe(`Cache ${DASH}`);
    expect(unknownLifetime.tooltip).toContain('is not known');
  });

  it('names the plugin when the gateway lacks it, and still lists the stock cache counts', () => {
    const segment = describeCache(
      {
        metrics: toSessionMetricsView(ABSENT, NOW),
        lastUsage: { cache_read_tokens: 700, cache_write_tokens: 0 },
        sessionModel: null,
      },
      NOW,
    );
    expect(segment.text).toBe(`Cache ${DASH}`);
    expect(segment.tooltip).toContain(BRIDGE_PLUGIN);
    expect(segment.tooltip).toContain('Last turn: 700 cached tokens read, 0 written');
  });
});

describe('figures across a gateway restart', () => {
  const lastTurn = view();

  it('takes a measured answer whole', () => {
    const next = view({ context: { used: 90_000, max: 200_000, estimated: false, maxDefaulted: false, compressions: 0 } }, NOW + 5000);
    expect(mergeSessionMetrics(lastTurn, next)).toBe(next);
    const live = view({ source: 'live' }, NOW + 5000);
    expect(mergeSessionMetrics(lastTurn, live)).toBe(live);
  });

  it('keeps the last turn’s context when the gateway only has its store left', () => {
    const stored = view(
      {
        source: 'stored',
        tokenScope: 'session',
        context: null,
        cache: { warmUntil: NOW / 1000 + 200, tier: '5m', confidence: 'declared', reason: 'requested' },
      },
      NOW + 5000,
    );
    const merged = mergeSessionMetrics(lastTurn, stored);
    expect(merged.context).toEqual(lastTurn.context);
    expect(merged.source).toBe('last_turn');
    expect(merged.tokenScope).toBe('turn');
    // The stored cache clock is newer knowledge than what Iris held.
    expect(merged.cacheWarmUntilMs).toBe(stored.cacheWarmUntilMs);
  });

  it('keeps everything when the restarted gateway knows nothing', () => {
    const none = view(
      { source: 'none', context: null, cache: { warmUntil: null, tier: null, confidence: null, reason: null } },
      NOW + 5000,
    );
    expect(mergeSessionMetrics(lastTurn, none)).toBe(lastTurn);
  });

  it('takes the new answer when there was nothing better before', () => {
    const stored = view({ source: 'stored', context: null });
    expect(mergeSessionMetrics(null, stored)).toBe(stored);
    expect(mergeSessionMetrics(view({ source: 'none', context: null }), stored)).toBe(stored);
    expect(mergeSessionMetrics(toSessionMetricsView(ABSENT, NOW), stored)).toBe(stored);
  });

  it('shows the dash again if the plugin is gone after the restart', () => {
    const absent = toSessionMetricsView(ABSENT, NOW + 5000);
    expect(mergeSessionMetrics(lastTurn, absent)).toBe(absent);
  });
});

describe('tokens per second', () => {
  const measured: TurnRate = {
    tokensPerSecond: 41.6,
    approximate: false,
    timeToFirstTokenMs: 1200,
    outputTokens: 640,
    generationMs: 15_385,
  };
  const estimate: TurnRate = { ...measured, tokensPerSecond: 37.2, approximate: true, outputTokens: 150, generationMs: 4032 };

  it('formats the rate, with a tilde when approximate and a decimal when slow', () => {
    expect(formatRate(measured)).toBe('42 t/s');
    expect(formatRate(estimate)).toBe('~37 t/s');
    expect(formatRate({ ...measured, tokensPerSecond: 4.26 })).toBe('4.3 t/s');
    expect(formatRate({ ...measured, tokensPerSecond: 7 })).toBe('7 t/s');
  });

  it('shows the last finished turn when idle', () => {
    const segment = describeRate({ live: null, last: measured, streaming: false });
    expect(segment.text).toBe('42 t/s');
    expect(segment.tooltip).toContain('Time to first token: 1.2s');
    expect(segment.tooltip).toContain('640 output tokens in 15s of generation');
    expect(segment.tooltip).toContain('wait for the first token is not counted');
  });

  it('shows the approximate live rate while streaming, not the previous turn', () => {
    const segment = describeRate({ live: estimate, last: measured, streaming: true });
    expect(segment.text).toBe('~37 t/s');
    expect(segment.tone).toBe('accent');
    expect(segment.tooltip).toContain('estimated from the streamed text');
  });

  it('shows a dash while a turn has not produced tokens yet, and before any turn', () => {
    expect(describeRate({ live: null, last: measured, streaming: true }).text).toBe(`${DASH} t/s`);
    const idle = describeRate({ live: null, last: null, streaming: false });
    expect(idle.text).toBe(`${DASH} t/s`);
    expect(idle.tone).toBe('dim');
  });

  it('says when a finished turn could only be measured approximately', () => {
    const segment = describeRate({ live: null, last: { ...measured, approximate: true }, streaming: false });
    expect(segment.text).toBe('~42 t/s');
    expect(segment.tooltip).toContain('approximate');
  });
});

describe('version, commits behind and update marker', () => {
  const input = {
    appVersion: '0.4.1',
    buildSha: 'aaaa1111bbbb',
    buildDate: '2026-12-08T10:30:00Z',
    checkedAtMs: NOW,
  };

  it('shows the version and short build commit', () => {
    const segment = describeVersion({ ...input, status: deploy() });
    expect(segment.text).toBe('Iris v0.4.1 · aaaa111');
    expect(segment.compactText).toBe('Iris v0.4.1');
    expect(segment.tooltip).toContain('Last updated:');
    expect(segment.tooltip).toContain('(built)');
    expect(segment.tooltip).toContain('Latest available: v0.4.2 · aaaa111 (up to date)');
    expect(segment.tooltip).toContain('Last checked:');
    expect(segment.tone).toBe('normal');
  });

  it('shows commits ahead of the latest release tag when running ahead on main', () => {
    const segment = describeVersion({
      ...input,
      latestTag: 'v0.4.1',
      commitsAheadOfTag: 3,
      status: deploy(),
    });
    expect(segment.text).toBe('Iris v0.4.1+3 · aaaa111');
    expect(segment.compactText).toBe('Iris v0.4.1+3');
    expect(segment.tooltip).toContain('3 commits ahead of v0.4.1');
  });

  it('keeps Hermes gateway version clearly separated from the Iris app version', () => {
    expect(describeHermesVersion(null)).toBeNull();
    expect(describeHermesVersion('  ')).toBeNull();
    const hermes = describeHermesVersion('2026.12.1', 'Local Workstation');
    expect(hermes?.text).toBe('Hermes v2026.12.1');
    expect(hermes?.tooltip).toContain('Hermes gateway v2026.12.1');
    expect(hermes?.tooltip).toContain('Local Workstation');
  });

  it('keeps every tooltip line short enough to stay on screen beside the window edge', () => {
    const segments = [
      describeVersion({ ...input, status: deploy({ repoHeadSha: 'cccc2222dddd', commitsBehind: 12 }) }),
      describeVersion({ ...input, status: deploy({ repoAvailable: false, repoHeadSha: null }) }),
      describeBehind(deploy({ commitsBehind: 12 })) as StatusSegment,
      describeUpdate(deploy({ appStale: true })) as StatusSegment,
    ];
    for (const segment of segments) {
      for (const line of segment.tooltip.split('\n')) {
        expect(line.length, line).toBeLessThanOrEqual(75);
      }
    }
  });

  it('shows only the version for an unstamped build and falls back to the install time', () => {
    const segment = describeVersion({
      ...input,
      buildSha: 'unstamped',
      buildDate: 'unstamped',
      status: deploy({ runningBuildSha: 'unstamped' }),
    });
    expect(segment.text).toBe('Iris v0.4.1');
    expect(segment.tooltip).toContain('(installed)');
  });

  it('names the latest commit and how far behind the build is', () => {
    const segment = describeVersion({
      ...input,
      status: deploy({ repoHeadSha: 'cccc2222dddd', commitsBehind: 3 }),
    });
    expect(segment.tooltip).toContain('Latest available: v0.4.2 · cccc222 (3 behind)');
  });

  it('says so when there is nothing to compare with or no check has run', () => {
    expect(
      describeVersion({ ...input, status: deploy({ repoAvailable: false, repoHeadSha: null }) }).tooltip,
    ).toContain('no source folder');
    const unchecked = describeVersion({ ...input, status: null, checkedAtMs: null });
    expect(unchecked.tooltip).toContain('not checked yet');
    expect(unchecked.tooltip).not.toContain('Last checked');
  });

  it('labels commits behind only when greater than zero', () => {
    expect(commitsBehindLabel(3)).toBe('3 behind');
    expect(commitsBehindLabel(1)).toBe('1 behind');
    expect(commitsBehindLabel(0)).toBeNull();
    expect(commitsBehindLabel(null)).toBeNull();
    expect(commitsBehindLabel(undefined)).toBeNull();
    expect(commitsBehindLabel(-2)).toBeNull();
    expect(commitsBehindLabel(Number.NaN)).toBeNull();
  });

  it('adds the commits-behind segment only when there is a count to show', () => {
    expect(describeBehind(deploy())).toBeNull();
    expect(describeBehind(deploy({ commitsBehind: null }))).toBeNull();
    expect(describeBehind(null)).toBeNull();
    const behind = describeBehind(deploy({ commitsBehind: 3 }));
    expect(behind?.text).toBe('Iris 3 behind');
    expect(behind?.tooltip).toBe('3 newer Iris commits available on main.');
    expect(describeBehind(deploy({ commitsBehind: 1 }))?.tooltip).toBe(
      '1 newer Iris commit available on main.',
    );
  });

  it('marks an available update and makes it clickable', () => {
    expect(describeUpdate(deploy())).toBeNull();
    expect(describeUpdate(null)).toBeNull();
    const update = describeUpdate(deploy({ appStale: true, rustStale: true }));
    expect(update?.action).toBe('open-update');
    expect(update?.text).toBe('Update available');
    expect(update?.tone).toBe('warn');
  });

  it('does not offer an update that is already being installed', () => {
    expect(updateAvailable(deploy({ appStale: true, buildingApp: true }))).toBe(false);
  });
});

describe('turn tokens', () => {
  const last = { input_tokens: 12_432, output_tokens: 830, cache_read_tokens: 8_123, cache_write_tokens: 0 };

  it('keeps the last report while streaming until the run supplies its own figures', () => {
    const waiting = describeTurnTokens(null, last, true);
    expect(waiting.text).toBe('12.4k in · 830 out');
    expect(waiting.tooltip).toContain('Last reported turn');
    expect(waiting.tooltip).toContain('Input: 12,432 · Output: 830');
    expect(waiting.tooltip).toContain('Cache read: 8,123');
    expect(waiting.tooltip).toContain('Cache write: 0');
    const live = describeTurnTokens({ output_tokens: 0 }, last, true);
    expect(live.text).toBe('— in · 0 out');
    expect(live.tooltip).toContain('This turn');
    expect(live.tooltip).not.toMatch(/Cache|12,432/);
  });

  it('does not infer counts from a total, missing data or invalid values', () => {
    for (const usage of [null, { total_tokens: 1000 }, { input_tokens: -1, output_tokens: NaN }]) {
      expect(describeTurnTokens(null, usage, false).text).toBe('— in · — out');
    }
  });
});

describe('narrow windows', () => {
  const session = { metrics: view(), lastUsage: null, sessionModel: null };
  const rate: TurnRate = { tokensPerSecond: 42, approximate: false, timeToFirstTokenMs: 900, outputTokens: 600, generationMs: 14_000 };
  const status = deploy({ appStale: true, commitsBehind: 3, repoHeadSha: 'cccc2222dddd' });
  const all: StatusSegment[] = [
    describeContext(session),
    describeCache(session, NOW),
    describeTurnTokens(null, { input_tokens: 12_432, output_tokens: 830 }, false),
    describeRate({ live: null, last: rate, streaming: false }),
    describeUpdate(status) as StatusSegment,
    describeBehind(status) as StatusSegment,
    describeHermesVersion('2026.12.1', 'Local') as StatusSegment,
    describeVersion({ appVersion: '0.4.1', buildSha: 'aaaa1111bbbb', buildDate: '', status, checkedAtMs: NOW }),
  ];

  function fits(modes: Record<string, string>, width: number): boolean {
    const shown = all.filter((s) => modes[s.id] !== 'hidden');
    const used = shown.reduce((sum, s) => sum + segmentWidth(s, modes[s.id] as 'full' | 'compact'), 0);
    return used + (shown.length - 1) * 4 + 32 <= width;
  }

  it('shows everything in full when there is room', () => {
    const modes = resolveSegmentModes(all, 1400);
    expect(Object.values(modes).every((mode) => mode === 'full')).toBe(true);
  });

  it('shows everything in full before the bar has been measured', () => {
    expect(Object.values(resolveSegmentModes(all, 0)).every((mode) => mode === 'full')).toBe(true);
  });

  it('gives way in the defined order as the window narrows', () => {
    const order: string[] = [];
    let previous = resolveSegmentModes(all, 1400);
    for (let width = 1400; width >= 60; width -= 2) {
      const modes = resolveSegmentModes(all, width);
      for (const segment of all) {
        if (modes[segment.id] !== previous[segment.id]) {
          order.push(`${segment.id}:${modes[segment.id]}`);
        }
      }
      previous = modes;
    }
    // `rate` has no collapsed form, so its only step is to hide.
    expect(order).toEqual(COLLAPSE_STEPS.map(([id, mode]) => `${id}:${mode}`));
  });

  it('never collapses more than the width requires', () => {
    for (let width = 1400; width >= 300; width -= 10) {
      const modes = resolveSegmentModes(all, width);
      const steps = COLLAPSE_STEPS.filter(([id, mode]) => {
        const applied = modes[id];
        return mode === 'compact' ? applied !== 'full' : applied === 'hidden';
      }).length;
      if (steps > 0) {
        // Undoing the last applied step would no longer fit.
        const undone = resolveSegmentModes(all, width + 1000);
        expect(fits(undone, width)).toBe(false);
      }
      expect(fits(modes, width)).toBe(true);
    }
  });

  it('keeps the version on screen however narrow the window is', () => {
    const modes = resolveSegmentModes(all, 40);
    expect(modes.version).toBe('compact');
    expect(modes.context).toBe('hidden');
    expect(modes.cache).toBe('hidden');
    expect(modes.rate).toBe('hidden');
    expect(modes['turn-tokens']).toBe('hidden');
    expect(modes.behind).toBe('hidden');
    expect(modes.update).toBe('compact');
  });

  it('skips steps for segments that are not on the bar', () => {
    const versionOnly = all.filter((s) => s.id === 'version');
    expect(resolveSegmentModes(versionOnly, 400)).toEqual({ version: 'full' });
    expect(resolveSegmentModes(versionOnly, 60)).toEqual({ version: 'compact' });
  });

  it('measures a collapsed segment narrower than its full form', () => {
    for (const segment of all) {
      if (segment.compactText !== null) {
        expect(segmentWidth(segment, 'compact')).toBeLessThan(segmentWidth(segment, 'full'));
      }
      expect(segmentWidth(segment, 'hidden')).toBe(0);
    }
  });
});

describe('items the user takes off the bar', () => {
  it('reads a saved list: known ids only, each once, in the order of the bar', () => {
    expect(parseHiddenStatusItems(['version', 'nope', 'cache', 'cache', 7])).toEqual(['cache', 'version']);
    expect(parseHiddenStatusItems(undefined)).toEqual([]);
    expect(parseHiddenStatusItems('cache')).toEqual([]);
  });

  it('hides an item and shows it again', () => {
    const hidden = toggleHiddenStatusItem([], 'rate');
    expect(hidden).toEqual(['rate']);
    expect(toggleHiddenStatusItem(hidden, 'context')).toEqual(['context', 'rate']);
    expect(toggleHiddenStatusItem(hidden, 'rate')).toEqual([]);
    expect(toggleHiddenStatusItem(hidden, 'unknown')).toEqual(['rate']);
  });

  it('never offers to hide the update notice', () => {
    expect(HIDEABLE_STATUS_ITEMS.map((item) => item.id)).not.toContain('update');
  });
});

describe('usage figures as text', () => {
  const segment = (id: string, side: 'left' | 'right', label: string, text: string): StatusSegment =>
    ({ id, side, label, text, tone: 'normal' }) as StatusSegment;

  it('gives one line per session figure and leaves the versions out', () => {
    expect(
      usageFiguresText([
        segment('context', 'left', 'Context window', ' 42% '),
        segment('turn-tokens', 'left', 'Turn tokens', '1.8k'),
        segment('version', 'right', 'Iris version', 'v1.2.3'),
      ]),
    ).toBe('Context window: 42%\nTurn tokens: 1.8k');
  });

  it('is empty when no session is in view', () => {
    expect(usageFiguresText([segment('version', 'right', 'Iris version', 'v1.2.3')])).toBe('');
  });
});
