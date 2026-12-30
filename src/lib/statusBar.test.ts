import { describe, expect, it } from 'vitest';
import { describeGpu } from './gpuStatus';
import {
  BRIDGE_PLUGIN,
  COLLAPSE_STEPS,
  DASH,
  cacheNextChangeDelayMs,
  cacheState,
  cacheTimeLeftLabel,
  commitsBehindLabel,
  describeBehind,
  describeBridgeUpdate,
  describeCache,
  describeHermesVersion,
  describeMessageCount,
  describeRate,
  describeTurnTokens,
  describeUpdate,
  describeVersion,
  formatCompactTokens,
  formatRate,
  formatSeconds,
  HIDEABLE_STATUS_ITEMS,
  effectiveHiddenStatusItems,
  describeBridgeAttention,
  bridgeUpdateBatchDoneAt,
  isStatusBarItemVisible,
  parseHiddenStatusItems,
  parseStatusBarAccountUsage,
  providerUsageIcon,
  setStatusBarItemVisible,
  toggleHiddenStatusItem,
  usageFiguresText,
  mergeSessionMetrics,
  resolveSegmentModes,
  segmentWidth,
  statusBarIconColor,
  summarizeAccountUsage,
  toSessionMetricsView,
  updateAvailable,
  type SessionMetricsView,
  type StatusSegment,
} from './statusBar';
import type { DeployStatus, HostHealthStatus, SessionMetrics, TurnRate } from './types';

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

  it('explains active model time clearly for multi-tool, hidden-reasoning, or buffered turns', () => {
    const modelTime: TurnRate = {
      tokensPerSecond: 48.0,
      approximate: true,
      basis: 'model_time',
      timeToFirstTokenMs: 1400,
      outputTokens: 2200,
      generationMs: 45_800,
    };
    const segment = describeRate({ live: null, last: modelTime, streaming: false });
    expect(segment.text).toBe('~48 t/s');
    expect(segment.tone).toBe('normal');
    expect(segment.tooltip).toContain('2,200 output tokens in 46s of model time (tool and wait time excluded).');
    expect(segment.tooltip).toContain('tool execution and wait pauses are excluded');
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

  it('omits a different release’s count from the bar and tooltip', () => {
    const segment = describeVersion({
      ...input, status: deploy(), latestTag: 'v0.3.0', commitsAheadOfTag: 86,
    });
    expect(segment.text).toBe('Iris v0.4.1 · aaaa111');
    expect(segment.compactText).toBe('Iris v0.4.1');
    expect(segment.tooltip).not.toContain('ahead of');
    expect(segment.tooltip).not.toContain('+86');
  });

  it('keeps a positive count when the tag name is absent', () => {
    const segment = describeVersion({ ...input, status: deploy(), commitsAheadOfTag: 1 });
    expect(segment.text).toBe('Iris v0.4.1+1 · aaaa111');
    expect(segment.tooltip).toContain('1 commit ahead of v0.4.1');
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
    describeCache(session, NOW),
    describeTurnTokens(null, { input_tokens: 12_432, output_tokens: 830 }, false),
    describeRate({ live: null, last: rate, streaming: false }),
    describeMessageCount(201) as StatusSegment,
    describeGpu([{ index: 0, name: 'Demo GPU', utilization: 13, memoryUsedBytes: 5734 * 1024 ** 2, memoryTotalBytes: 32 * 1024 ** 3, temperature: 48 }]) as StatusSegment,
    describeBridgeUpdate([
      {
        hostId: 'host-studio',
        name: 'Studio',
        baseUrl: 'https://studio.example.test:8642',
        online: true,
        status: 'ok',
        version: '1.0.0',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 10,
        hasSecret: true,
        error: null,
        issues: [],
        bridgePlugin: { state: 'behind', version: '0.13.0', expectedVersion: '0.14.0' },
      },
    ]) as StatusSegment,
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
    const modes = resolveSegmentModes(all, 1600);
    expect(Object.values(modes).every((mode) => mode === 'full')).toBe(true);
  });

  it('shows everything in full before the bar has been measured', () => {
    expect(Object.values(resolveSegmentModes(all, 0)).every((mode) => mode === 'full')).toBe(true);
  });

  it('gives way in the defined order as the window narrows', () => {
    const order: string[] = [];
    let previous = resolveSegmentModes(all, 1600);
    for (let width = 1600; width >= 60; width -= 2) {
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
    for (let width = 1600; width >= 300; width -= 10) {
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

  it('ignores a saved choice for the context item, which left the bar for the composer', () => {
    expect(HIDEABLE_STATUS_ITEMS.map((item) => item.id)).not.toContain('context');
    expect(parseHiddenStatusItems(['context'])).toEqual([]);
    expect(parseHiddenStatusItems(['context', 'rate'])).toEqual(['rate']);
    expect(toggleHiddenStatusItem(['context', 'rate'], 'cache')).toEqual(['cache', 'rate']);
    expect(COLLAPSE_STEPS.map(([id]) => id)).not.toContain('context');
  });

  it('hides an item and shows it again', () => {
    const hidden = toggleHiddenStatusItem([], 'rate');
    expect(hidden).toEqual(['rate']);
    expect(toggleHiddenStatusItem(hidden, 'cache')).toEqual(['cache', 'rate']);
    expect(toggleHiddenStatusItem(hidden, 'rate')).toEqual([]);
    expect(toggleHiddenStatusItem(hidden, 'unknown')).toEqual(['rate']);
    expect(toggleHiddenStatusItem([], 'gpu')).toEqual(['gpu']);
    expect(toggleHiddenStatusItem(['gpu'], 'gpu')).toEqual([]);
  });

  it('never offers to hide the update notice', () => {
    expect(HIDEABLE_STATUS_ITEMS.map((item) => item.id)).not.toContain('update');
  });

  it('keeps Settings and the status bar menu in sync across all 9 hideable items including account usage', () => {
    const initial = { hiddenItems: [] as string[], showAccountUsage: false };
    expect(effectiveHiddenStatusItems(initial)).toEqual(['account-usage']);
    expect(isStatusBarItemVisible('account-usage', initial)).toBe(false);
    expect(isStatusBarItemVisible('gpu', initial)).toBe(true);

    const withUsage = setStatusBarItemVisible(initial, 'account-usage', true);
    expect(withUsage).toEqual({ hiddenItems: [], showAccountUsage: true });
    expect(effectiveHiddenStatusItems(withUsage)).toEqual([]);
    expect(isStatusBarItemVisible('account-usage', withUsage)).toBe(true);

    const legacyHidden = { hiddenItems: ['account-usage', 'messages'], showAccountUsage: true };
    expect(isStatusBarItemVisible('account-usage', legacyHidden)).toBe(false);
    expect(effectiveHiddenStatusItems(legacyHidden)).toEqual(['messages', 'account-usage']);
    expect(setStatusBarItemVisible(legacyHidden, 'account-usage', true)).toEqual({
      hiddenItems: ['messages'],
      showAccountUsage: true,
    });
    expect(setStatusBarItemVisible(legacyHidden, 'account-usage', false)).toEqual({
      hiddenItems: ['messages'],
      showAccountUsage: false,
    });

    const hidMessages = setStatusBarItemVisible(withUsage, 'messages', false);
    expect(hidMessages).toEqual({ hiddenItems: ['messages'], showAccountUsage: true });
    expect(setStatusBarItemVisible(hidMessages, 'messages', true)).toEqual({
      hiddenItems: [],
      showAccountUsage: true,
    });
  });
});

describe('usage figures as text', () => {
  const segment = (id: string, side: 'left' | 'right', label: string, text: string): StatusSegment =>
    ({ id, side, label, text, tone: 'normal' }) as StatusSegment;

  it('gives one line per session figure and leaves the versions out', () => {
    expect(
      usageFiguresText([
        segment('cache', 'left', 'Prompt cache', ' Cache warm · 4m '),
        segment('turn-tokens', 'left', 'Turn tokens', '1.8k'),
        segment('version', 'right', 'Iris version', 'v1.2.3'),
      ]),
    ).toBe('Prompt cache: Cache warm · 4m\nTurn tokens: 1.8k');
  });

  it('is empty when no session is in view', () => {
    expect(usageFiguresText([segment('version', 'right', 'Iris version', 'v1.2.3')])).toBe('');
  });
});

describe('message count', () => {
  it('reads like the count it replaces in the chat header', () => {
    const segment = describeMessageCount(201)!;
    expect(segment).toMatchObject({ id: 'messages', side: 'left', text: '201 msgs', label: 'Messages' });
    expect(segment.tooltip).toBe('201 messages in this session.');
    expect(describeMessageCount(1)!.text).toBe('1 msg');
    expect(describeMessageCount(0)!.text).toBe('0 msgs');
  });

  it('is left out when the count is not known', () => {
    expect(describeMessageCount(null)).toBeNull();
    expect(describeMessageCount(undefined)).toBeNull();
    expect(describeMessageCount(Number.NaN)).toBeNull();
  });

  it('can be hidden from the menu and gives way in a narrow bar', () => {
    expect(HIDEABLE_STATUS_ITEMS.map((item) => item.id)).toContain('messages');
    expect(COLLAPSE_STEPS).toContainEqual(['messages', 'hidden']);
  });
});

describe('status bar icon semantic colors', () => {
  it('maps warm flame, cold snowflake, and tok/s bolt to theme tokens and leaves others inherited', () => {
    expect(statusBarIconColor('flame')).toBe('var(--status-icon-warm)');
    expect(statusBarIconColor('snowflake')).toBe('var(--status-icon-cold)');
    expect(statusBarIconColor('bolt')).toBe('var(--status-icon-bolt)');
    expect(statusBarIconColor('cache')).toBeNull();
    expect(statusBarIconColor('update')).toBeNull();
    expect(statusBarIconColor('behind')).toBeNull();
  });
});

describe('status bar account usage strip', () => {
  it('defaults off unless explicitly enabled', () => {
    expect(parseStatusBarAccountUsage(undefined)).toBe(false);
    expect(parseStatusBarAccountUsage(false)).toBe(false);
    expect(parseStatusBarAccountUsage('true')).toBe(false);
    expect(parseStatusBarAccountUsage(true)).toBe(true);
  });

  it('maps provider slugs to bundled lab icons', () => {
    expect(providerUsageIcon('anthropic')).toBe('claude');
    expect(providerUsageIcon('google')).toBe('gemini');
    expect(providerUsageIcon('openai')).toBe('openai');
    expect(providerUsageIcon('xai')).toBe('grok');
    expect(providerUsageIcon('unknown-provider')).toBe('generic');
  });

  it('summarizes provider account pools and degrades cleanly when unavailable', () => {
    expect(summarizeAccountUsage(null)).toEqual([]);
    expect(
      summarizeAccountUsage({ bridgeAvailable: false, agentId: 'a', hostName: 'Local', providers: [] }),
    ).toEqual([]);

    const summary = summarizeAccountUsage({
      bridgeAvailable: true,
      agentId: 'agent-alpha',
      hostName: 'Local',
      providers: [
        {
          provider: 'anthropic',
          name: 'Anthropic',
          accounts: [
            { id: 'a1', label: 'Primary', authType: 'oauth', priority: 1, active: true, status: 'ready', statusDetail: '42% used', requestCount: 120 },
          ],
        },
        {
          provider: 'openai',
          name: 'OpenAI',
          accounts: [
            { id: 'o1', label: 'Team', authType: 'oauth', priority: 1, active: true, status: 'ready', statusDetail: null, requestCount: 30 },
            { id: 'o2', label: 'Backup', authType: 'oauth', priority: 2, active: false, status: 'cooldown', statusDetail: 'Cooling down', requestCount: 10 },
          ],
        },
      ],
    });
    expect(summary).toHaveLength(2);
    expect(summary[0]).toMatchObject({ provider: 'anthropic', icon: 'claude', percent: 42, statusLabel: null });
    expect(summary[0].tooltip).toContain('Anthropic: 42% used');
    expect(summary[1]).toMatchObject({ provider: 'openai', icon: 'openai', percent: null, statusLabel: '1/2 limited' });
    expect(summary[1].tooltip).toContain('OpenAI: 1/2 limited');
    expect(summary[1].tooltip).not.toContain('% used');
  });
});

describe('gateway bridge plugin update signal', () => {
  function host(overrides: Partial<HostHealthStatus> = {}): HostHealthStatus {
    return {
      hostId: 'host-studio',
      name: 'Studio Server',
      baseUrl: 'https://studio.example.test:8642',
      online: true,
      status: 'ok',
      version: '1.0.0',
      gatewayState: 'running',
      activeRuns: 0,
      latencyMs: 12,
      hasSecret: true,
      error: null,
      issues: [],
      ...overrides,
    };
  }

  it('shows nothing when all hosts are current, not installed, or offline/unknown', () => {
    const states = [
      host({
        hostId: 'h1',
        name: 'Current Host',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0' },
      }),
      host({
        hostId: 'h2',
        name: 'No Plugin Host',
        bridgePlugin: { state: 'not_installed', version: null, expectedVersion: '0.14.0' },
      }),
      host({
        hostId: 'h3',
        name: 'Offline Host',
        online: false,
        status: 'offline',
        bridgePlugin: { state: 'behind', version: '0.12.0', expectedVersion: '0.14.0' },
      }),
      host({
        hostId: 'h4',
        name: 'Connecting Host',
        online: true,
        status: 'connecting',
        bridgePlugin: { state: 'unknown', version: null, expectedVersion: '0.14.0' },
      }),
    ];
    expect(describeBridgeAttention(states)).toBeNull();
    expect(describeBridgeUpdate(states)).toBeNull();
  });

  it('quietly names a behind host and its behind agents, opening the update dialog', () => {
    const seg = describeBridgeUpdate([
      host({
        hostId: 'h1',
        name: 'Local Gateway',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0' },
      }),
      host({
        hostId: 'h2',
        name: 'Studio Server',
        bridgePlugin: {
          state: 'behind',
          version: '0.13.0',
          expectedVersion: '0.14.0',
          behindAgents: ['Juniper'],
        },
      }),
    ]);
    expect(seg).not.toBeNull();
    expect(seg?.id).toBe('bridge-update');
    expect(seg?.action).toBe('open-update');
    expect(seg?.tone).toBe('warn');
    expect(seg?.text).toBe('Plugin behind · Studio Server');
    expect(seg?.tooltip).toContain('Studio Server: v0.13.0 (Iris carries v0.14.0) on Juniper');
    expect(seg?.tooltip).toContain('check for an Iris update');
  });

  it('summarizes multiple behind hosts, missing version fields, and Main fingerprint mismatches', () => {
    const seg = describeBridgeUpdate([
      host({
        hostId: 'h1',
        name: 'Build Box',
        bridgePlugin: { state: 'behind', version: null, expectedVersion: '0.14.0' },
      }),
      host({
        hostId: 'h2',
        name: 'Dev Box',
        bridgePlugin: {
          state: 'behind',
          version: '0.14.0',
          expectedVersion: '0.14.0',
          fingerprintMismatch: true,
        },
      }),
    ]);
    expect(seg?.text).toBe('Plugin behind · Build Box +1');
    expect(seg?.tooltip).toContain('Build Box: older version (Iris carries v0.14.0)');
    expect(seg?.tooltip).toContain('Dev Box: v0.14.0 (code differs from this build)');
  });

  it('reports post-update batch outcomes quietly: updated, waiting, failed and restored, and handoff failure', () => {
    const now = 2_000_000;
    const batch = {
      channel: 'stable',
      startedAtSecs: now - 30,
      entries: [
        { hostId: 'h-ok', hostName: 'Studio Server', handoff: 'handed_off', toVersion: '0.15.0' },
        { hostId: 'h-wait', hostName: 'Canary Box', handoff: 'handed_off', toVersion: '0.15.0' },
        { hostId: 'h-fail', hostName: 'Staging Box', handoff: 'handed_off', toVersion: '0.15.0' },
      ],
    };
    const states = [
      host({
        hostId: 'h-ok',
        name: 'Studio Server',
        bridgePlugin: {
          state: 'current',
          version: '0.15.0',
          expectedVersion: '0.15.0',
          updateState: { status: 'updated', toVersion: '0.15.0', updatedAt: now - 10 },
        },
      }),
      host({
        hostId: 'h-wait',
        name: 'Canary Box',
        bridgePlugin: {
          state: 'behind',
          version: '0.14.0',
          expectedVersion: '0.15.0',
          updateState: { status: 'waiting_for_idle', liveSessions: 2, updatedAt: now - 5 },
        },
      }),
      host({
        hostId: 'h-fail',
        name: 'Staging Box',
        bridgePlugin: {
          state: 'behind',
          version: '0.14.0',
          expectedVersion: '0.15.0',
          updateState: {
            status: 'failed_restored',
            message: 'Health check failed; v0.14.0 restored.',
            updatedAt: now - 8,
          },
        },
      }),
    ];

    const mixed = describeBridgeUpdate(states, batch, now);
    expect(mixed?.id).toBe('bridge-update');
    expect(mixed?.action).toBe('open-hosts');
    expect(mixed?.tone).toBe('danger');
    expect(mixed?.text).toBe('Gateways: 1 updated, 1 waiting, 1 failed');
    expect(mixed?.tooltip).toContain('Studio Server: updated to v0.15.0');
    expect(mixed?.tooltip).toContain('Canary Box: waiting for 2 live chats to finish');
    expect(mixed?.tooltip).toContain('Staging Box: Health check failed; v0.14.0 restored.');

    // Single updated host shows quiet green confirmation.
    const singleOk = describeBridgeUpdate(
      [states[0]],
      { channel: 'stable', startedAtSecs: now - 30, entries: [batch.entries[0]] },
      now,
    );
    expect(singleOk?.tone).toBe('ok');
    expect(singleOk?.text).toBe('Plugin updated · Studio Server');

    // Single waiting host shows quiet amber waiting status.
    const singleWait = describeBridgeUpdate(
      [states[1]],
      { channel: 'stable', startedAtSecs: now - 30, entries: [batch.entries[1]] },
      now,
    );
    expect(singleWait?.tone).toBe('warn');
    expect(singleWait?.text).toBe('Plugin waiting · Canary Box');

    // Single failed-and-restored host shows quiet danger restored status.
    const singleFail = describeBridgeUpdate(
      [states[2]],
      { channel: 'stable', startedAtSecs: now - 30, entries: [batch.entries[2]] },
      now,
    );
    expect(singleFail?.tone).toBe('danger');
    expect(singleFail?.text).toBe('Plugin restored · Staging Box');

    // Only a batch in which every gateway is updated may clear by itself.
    const only = (i: number) => ({ ...batch, entries: [batch.entries[i]] });
    // It counts from when the gateway finished, not from when Iris was opened.
    expect(bridgeUpdateBatchDoneAt(only(0), states)).toBe(now - 10);
    expect(bridgeUpdateBatchDoneAt(only(1), states)).toBeNull();
    expect(bridgeUpdateBatchDoneAt(only(2), states)).toBeNull();
    expect(bridgeUpdateBatchDoneAt(batch, states)).toBeNull();
    expect(bridgeUpdateBatchDoneAt(null, states)).toBeNull();

    // The Gateways entry in Settings names only what needs a look; good news is not "behind".
    expect(describeBridgeAttention([states[0]], only(0))).toBeNull();
    expect(describeBridgeAttention([states[1]], only(1))).toBe('Plugin updating');
    expect(describeBridgeAttention([states[2]], only(2))).toBe('Update failed');

    // A gateway outside the batch that is behind is not hidden by the good news.
    const other = host({
      hostId: 'h-other',
      name: 'Dev Box',
      bridgePlugin: { state: 'behind', version: '0.14.0', expectedVersion: '0.15.0' },
    });
    expect(describeBridgeAttention([states[0], other], only(0))).toBe('Plugin behind');
    expect(describeBridgeUpdate([states[0], other], only(0), now)?.text).toBe('Plugin behind · Dev Box');
  });

  it('reconciles a handoff_failed timeout against a newer live downloading, waiting, or restored job', () => {
    const now = 2_000_000;
    const timedOutBatch = {
      channel: 'main',
      startedAtSecs: now - 40,
      entries: [
        {
          hostId: 'h-slow',
          hostName: 'Slow Box',
          handoff: 'handoff_failed' as const,
          detail: 'Gateway did not answer in time before Iris restarted.',
        },
      ],
    };

    // Gateway kept going and is now waiting for a background task -> shows waiting, not failed.
    const waitingNow = describeBridgeUpdate(
      [
        host({
          hostId: 'h-slow',
          name: 'Slow Box',
          bridgePlugin: {
            state: 'behind',
            version: '0.14.0',
            expectedVersion: '0.15.0',
            updateState: {
              status: 'waiting_for_idle',
              backgroundTasks: 2,
              updatedAt: now - 10,
            },
          },
        }),
      ],
      timedOutBatch,
      now,
    );
    expect(waitingNow?.tone).toBe('warn');
    expect(waitingNow?.text).toBe('Plugin waiting · Slow Box');
    expect(waitingNow?.tooltip).toContain('waiting for 2 background tasks to finish');

    // Gateway finished restoring after a bad health check -> shows restored, not handoff failed.
    const restoredNow = describeBridgeUpdate(
      [
        host({
          hostId: 'h-slow',
          name: 'Slow Box',
          bridgePlugin: {
            state: 'behind',
            version: '0.14.0',
            expectedVersion: '0.15.0',
            updateState: {
              status: 'failed_restored',
              message: 'New plugin failed to load; v0.14.0 restored.',
              updatedAt: now - 5,
            },
          },
        }),
      ],
      timedOutBatch,
      now,
    );
    expect(restoredNow?.tone).toBe('danger');
    expect(restoredNow?.text).toBe('Plugin restored · Slow Box');
    expect(restoredNow?.tooltip).toContain('New plugin failed to load; v0.14.0 restored.');
  });

  it('keeps a single-host waiting bridge update visible in the status bar without a combined batch', () => {
    const waitingHost = host({
      hostId: 'h-busy',
      name: 'Workstation',
      bridgePlugin: {
        state: 'behind',
        version: '0.14.0',
        expectedVersion: '0.15.0',
        selfUpdateSupported: true,
        updateState: {
          status: 'waiting_for_idle',
          liveSessions: 1,
          canInterrupt: true,
          canCancel: true,
          message: 'Waiting for 1 running chat to finish before restarting the gateway…',
        },
      },
    });
    expect(describeBridgeAttention([waitingHost], null)).toBe('Plugin updating');
    const seg = describeBridgeUpdate([waitingHost], null);
    expect(seg).not.toBeNull();
    expect(seg?.text).toBe('Plugin waiting · Workstation');
    expect(seg?.tone).toBe('warn');
    expect(seg?.action).toBe('open-hosts');
    expect(seg?.tooltip).toContain('Waiting for 1 running chat');
  });
});
