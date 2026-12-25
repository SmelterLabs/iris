<script lang="ts">
  import StatusBar from '../lib/components/StatusBar.svelte';
  import ContextRing from '../lib/components/ContextRing.svelte';
  import { CONTEXT_AMBER_PERCENT, CONTEXT_RED_PERCENT } from '../lib/contextUsage';
  import { toSessionMetricsView, type SessionMetricsView } from '../lib/statusBar';
  import type { DeployStatus, RunUsage, SessionDensity, SessionMetrics, TurnRate } from '../lib/types';

  /** One state of the bar, built from invented figures. */
  interface Scenario {
    id: string;
    label: string;
    note: string;
    sessionActive: boolean;
    metrics: SessionMetrics | null;
    lastUsage: RunUsage | null;
    liveRate: TurnRate | null;
    lastRate: TurnRate | null;
    streaming: boolean;
    deploy: DeployStatus | null;
  }

  const nowSec = () => Date.now() / 1000;

  function metrics(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
    return {
      bridgeAvailable: true,
      source: 'last_turn',
      capturedAt: nowSec(),
      gatewayNow: nowSec(),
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
      cache: { warmUntil: nowSec() + 272, tier: '5m', confidence: 'declared', reason: 'requested' },
      ...overrides,
    };
  }

  const NO_PLUGIN: SessionMetrics = {
    ...metrics(),
    bridgeAvailable: false,
    source: 'none',
    model: null,
    provider: null,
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
      repoHeadVersion: '0.4.1',
      commitsBehind: 0,
      runningExeModifiedSecs: null,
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

  const measured: TurnRate = {
    tokensPerSecond: 42.3,
    approximate: false,
    timeToFirstTokenMs: 1200,
    outputTokens: 640,
    generationMs: 15_130,
  };
  const estimate: TurnRate = {
    tokensPerSecond: 37.4,
    approximate: true,
    timeToFirstTokenMs: 900,
    outputTokens: 150,
    generationMs: 4010,
  };
  const stockUsage: RunUsage = {
    input_tokens: 84000,
    output_tokens: 640,
    total_tokens: 84640,
    cache_read_tokens: 80000,
    cache_write_tokens: 2800,
  };
  const idle = { liveRate: null, lastRate: measured, streaming: false, lastUsage: stockUsage };

  type ContextFigures = NonNullable<SessionMetrics['context']>;

  function ringView(context: Partial<ContextFigures> | null, overrides: Partial<SessionMetrics> = {}) {
    return toSessionMetricsView(
      metrics({
        context: context
          ? { used: 0, max: 400000, estimated: false, maxDefaulted: false, compressions: 0, ...context }
          : null,
        ...overrides,
      }),
      Date.now(),
    );
  }

  /** Every state of the composer's context ring: unknown, then each percent at which it changes character. */
  const RINGS: Array<{ label: string; metrics: SessionMetricsView | null; sessionModel?: string }> = [
    { label: 'New session', metrics: null },
    { label: 'No plugin', metrics: toSessionMetricsView(NO_PLUGIN, Date.now()) },
    { label: 'After restart', metrics: ringView(null, { source: 'stored' }) },
    ...[0, 1, 19, 49, 50, 79, 80, 100].map((percent) => ({
      label: `${percent}%`,
      metrics: ringView({ used: percent === 19 ? 76800 : percent * 4000 }),
    })),
    { label: 'Over the limit', metrics: ringView({ used: 110012, max: 64000 }) },
    { label: 'Estimated', metrics: ringView({ used: 156000, max: 200000, estimated: true, compressions: 1 }) },
    { label: 'Other model served', metrics: ringView({ used: 64000, max: 256000 }), sessionModel: 'alpha-small' },
  ];

  /** Built on demand so cache deadlines are relative to the moment a scenario is picked. */
  function buildScenarios(): Scenario[] {
    return [
      {
        id: 'typical',
        label: 'Typical',
        note: 'Cache warm with about four and a half minutes left, last turn measured.',
        sessionActive: true,
        metrics: metrics(),
        ...idle,
        deploy: deploy(),
      },
      {
        id: 'last-minute',
        label: 'Cache: last 70 seconds',
        note: 'The countdown switches from minutes to seconds, then to Cache cold at zero.',
        sessionActive: true,
        metrics: metrics({ cache: { warmUntil: nowSec() + 70, tier: '5m', confidence: 'declared', reason: 'requested' } }),
        ...idle,
        deploy: deploy(),
      },
      {
        id: 'cold',
        label: 'Cache cold',
        note: 'The deadline has passed.',
        sessionActive: true,
        metrics: metrics({ cache: { warmUntil: nowSec() - 30, tier: '5m', confidence: 'declared', reason: 'requested' } }),
        ...idle,
        deploy: deploy(),
      },
      {
        id: 'unknown-cache',
        label: 'Cache unknown',
        note: 'The last turn used no prompt caching, so no expiry is shown.',
        sessionActive: true,
        metrics: metrics({
          tokens: { ...metrics().tokens, input: 84000, cacheRead: 0, cacheWrite: 0 },
          cache: { warmUntil: null, tier: null, confidence: null, reason: 'no_cache_activity' },
        }),
        ...idle,
        lastUsage: { ...stockUsage, cache_read_tokens: 0, cache_write_tokens: 0 },
        deploy: deploy(),
      },
      {
        id: 'streaming',
        label: 'Streaming',
        note: 'A turn is running: the rate is an estimate.',
        sessionActive: true,
        metrics: metrics({ source: 'live' }),
        lastUsage: stockUsage,
        liveRate: estimate,
        lastRate: measured,
        streaming: true,
        deploy: deploy(),
      },
      {
        id: 'no-plugin',
        label: 'No bridge plugin',
        note: 'Cache shows a dash and says what is needed. Tokens per second still works.',
        sessionActive: true,
        metrics: NO_PLUGIN,
        ...idle,
        deploy: deploy(),
      },
      {
        id: 'fresh',
        label: 'New session',
        note: 'Nothing has run yet: every session figure is a dash.',
        sessionActive: true,
        metrics: metrics({ source: 'none', context: null, cache: { warmUntil: null, tier: null, confidence: null, reason: null } }),
        lastUsage: null,
        liveRate: null,
        lastRate: null,
        streaming: false,
        deploy: deploy(),
      },
      {
        id: 'update',
        label: 'Update available, 3 behind',
        note: 'The update marker is a button. The version tooltip names the latest commit.',
        sessionActive: true,
        metrics: metrics(),
        ...idle,
        deploy: deploy({ appStale: true, rustStale: true, commitsBehind: 3, repoHeadSha: 'cccc2222dddd', repoHeadVersion: '0.4.2' }),
      },
      {
        id: 'no-session',
        label: 'No session in view',
        note: 'Settings, Schedules, or nothing selected: only the version items remain.',
        sessionActive: false,
        metrics: null,
        lastUsage: null,
        liveRate: null,
        lastRate: null,
        streaming: false,
        deploy: deploy({ commitsBehind: 1, repoHeadSha: 'cccc2222dddd' }),
      },
      {
        id: 'packaged',
        label: 'No source checkout',
        note: 'An installed copy with nothing to compare against.',
        sessionActive: true,
        metrics: metrics(),
        ...idle,
        deploy: deploy({ repoAvailable: false, repoHeadSha: null, repoHeadVersion: null, commitsBehind: null }),
      },
    ];
  }

  let scenarios = $state(buildScenarios());
  let scenarioId = $state('typical');
  let width = $state(1100);
  let density = $state<SessionDensity>('comfortable');
  let updateClicks = $state(0);
  let view = $state<SessionMetricsView | null>(null);

  const scenario = $derived(scenarios.find((s) => s.id === scenarioId) ?? scenarios[0]);

  function pick(id: string) {
    scenarios = buildScenarios();
    scenarioId = id;
    const chosen = scenarios.find((s) => s.id === id);
    view = chosen?.metrics ? toSessionMetricsView(chosen.metrics, Date.now()) : null;
  }

  pick('typical');
</script>

<div class="flex min-h-screen flex-col gap-5 p-6 iris-text">
  <header>
    <h1 class="text-base font-semibold iris-ink">Status bar check</h1>
    <p class="mt-1 max-w-2xl text-xs leading-relaxed iris-muted">
      The real status bar over invented figures. Pick a state, hover each item for its tooltip,
      and drag the slider to see what gives way as the bar gets narrower.
    </p>
  </header>

  <div class="flex flex-wrap gap-1.5" role="group" aria-label="State">
    {#each scenarios as item (item.id)}
      <button
        type="button"
        class="px-2.5 py-1 text-xs {item.id === scenarioId ? 'iris-pill-active' : 'iris-pill'}"
        aria-pressed={item.id === scenarioId}
        onclick={() => pick(item.id)}
      >
        {item.label}
      </button>
    {/each}
  </div>
  <p class="text-xs iris-muted" data-check="note">{scenario.note}</p>

  <div class="flex flex-wrap items-center gap-4 text-xs iris-muted">
    <label class="flex items-center gap-2">
      Bar width
      <input type="range" min="160" max="1400" step="10" bind:value={width} aria-label="Bar width" />
      <span class="w-14 font-mono iris-dim">{width}px</span>
    </label>
    <label class="flex items-center gap-2">
      Density
      <select class="iris-input px-2 py-1" bind:value={density} aria-label="Density">
        <option value="comfortable">Comfortable</option>
        <option value="compact">Compact</option>
      </select>
    </label>
    <span data-check="update-clicks">Update marker clicked: {updateClicks}</span>
  </div>

  <div class="iris-card overflow-hidden" style="width: {width}px; max-width: 100%;">
    <div class="flex h-24 items-center justify-center text-xs iris-dim">window content</div>
    <StatusBar
      {density}
      sessionActive={scenario.sessionActive}
      metrics={view}
      lastUsage={scenario.lastUsage}
      sessionModel="alpha-large"
      liveRate={scenario.liveRate}
      lastRate={scenario.lastRate}
      streaming={scenario.streaming}
      messageCount={scenario.sessionActive ? 201 : null}
      appVersion="0.4.1"
      buildSha="aaaa1111bbbb"
      buildDate="2026-12-08T10:30:00Z"
      deployStatus={scenario.deploy}
      deployCheckedAtMs={Date.now()}
      onOpenUpdate={() => (updateClicks += 1)}
    />
  </div>

  <section aria-label="Context ring" data-check="context-rings">
    <h2 class="text-xs font-semibold iris-ink">Context ring (composer)</h2>
    <p class="mt-1 max-w-2xl text-xs leading-relaxed iris-muted">
      The ring that sits beside Send, in every state: not known, then green, amber from
      {CONTEXT_AMBER_PERCENT}% and red from {CONTEXT_RED_PERCENT}%. Hover or focus a ring for its figures; click it to
      keep them open until Esc, a press outside or a second click.
    </p>
    <div class="iris-composer mt-2 flex w-fit flex-wrap items-end gap-4 px-4 py-3 text-[0.71875rem]">
      {#each RINGS as ring (ring.label)}
        <div class="flex flex-col items-center gap-1.5">
          <ContextRing metrics={ring.metrics} lastUsage={stockUsage} sessionModel={ring.sessionModel ?? 'alpha-large'} />
          <span class="iris-dim">{ring.label}</span>
        </div>
      {/each}
    </div>
  </section>
</div>
