<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    cacheNextChangeDelayMs,
    describeBehind,
    describeCache,
    describeContext,
    describeHermesVersion,
    describeRate,
    describeUpdate,
    describeVersion,
    resolveSegmentModes,
    type SegmentAction,
    type SessionMetricsView,
    type StatusSegment,
  } from '../statusBar';
  import type {
    DeployStatus,
    RunUsage,
    SessionDensity,
    TurnRate,
    UpdateCheckResult,
  } from '../types';
  import StatusBarIcon from './StatusBarIcon.svelte';

  /**
   * The bar along the bottom of the window: session figures on the left, version on the right.
   *
   * It renders a list of segments and knows nothing about what each one means. A segment is
   * described by one function in `statusBar.ts`; to add an item, write its `describe…`
   * function, add it to `segments` below and give it a place in `COLLAPSE_STEPS`.
   *
   * The bar starts no request and no polling. Its one timer runs only while a warm prompt
   * cache is counting down, and fires only when the countdown text changes.
   */
  interface Props {
    density: SessionDensity;
    /** Session figures are shown only while a session is in view. */
    sessionActive: boolean;
    metrics: SessionMetricsView | null;
    lastUsage: RunUsage | null;
    sessionModel: string | null;
    liveRate: TurnRate | null;
    lastRate: TurnRate | null;
    streaming: boolean;
    appVersion: string;
    buildSha: string;
    buildDate: string;
    latestTag?: string | null;
    commitsAheadOfTag?: number | null;
    deployStatus: DeployStatus | null;
    deployCheckedAtMs: number | null;
    updateCheck?: UpdateCheckResult | null;
    hermesVersion?: string | null;
    hermesHostName?: string | null;
    onOpenUpdate: () => void;
  }

  let {
    density,
    sessionActive,
    metrics,
    lastUsage,
    sessionModel,
    liveRate,
    lastRate,
    streaming,
    appVersion,
    buildSha,
    buildDate,
    latestTag = null,
    commitsAheadOfTag = null,
    deployStatus,
    deployCheckedAtMs,
    updateCheck = null,
    hermesVersion = null,
    hermesHostName = null,
    onOpenUpdate,
  }: Props = $props();

  let countdownTick = $state(0);
  let barWidth = $state(0);
  let countdownTimer: ReturnType<typeof setTimeout> | null = null;

  const warmUntilMs = $derived(sessionActive ? (metrics?.cacheWarmUntilMs ?? null) : null);

  // The time the cache state is judged against. It is read afresh on every countdown tick
  // and whenever the deadline changes, so a new deadline is never compared with a clock that
  // stood still while nothing was counting down.
  const now = $derived.by(() => {
    void countdownTick;
    void warmUntilMs;
    return Date.now();
  });

  // One timer, only while a warm cache is counting down. It is re-armed for the moment the
  // text next changes, and cleared as soon as the cache is cold, unknown or out of view.
  $effect(() => {
    if (countdownTimer) {
      clearTimeout(countdownTimer);
      countdownTimer = null;
    }
    const delay = cacheNextChangeDelayMs(warmUntilMs, now);
    if (delay === null) return;
    countdownTimer = setTimeout(() => {
      countdownTimer = null;
      countdownTick += 1;
    }, delay);
  });

  onDestroy(() => {
    if (countdownTimer) clearTimeout(countdownTimer);
  });

  const segments = $derived.by<StatusSegment[]>(() => {
    const list: Array<StatusSegment | null> = [];
    if (sessionActive) {
      const session = { metrics, lastUsage, sessionModel };
      list.push(
        describeContext(session),
        describeCache(session, now),
        describeRate({ live: liveRate, last: lastRate, streaming }),
      );
    }
    list.push(
      describeUpdate(deployStatus, updateCheck),
      describeBehind(deployStatus, updateCheck),
      describeHermesVersion(hermesVersion, hermesHostName),
      describeVersion({
        appVersion,
        buildSha,
        buildDate,
        latestTag,
        commitsAheadOfTag,
        status: deployStatus,
        checkedAtMs: deployCheckedAtMs,
        updateCheck,
      }),
    );
    return list.filter((segment): segment is StatusSegment => segment !== null);
  });

  const modes = $derived(resolveSegmentModes(segments, barWidth));
  const visible = $derived(segments.filter((segment) => (modes[segment.id] ?? 'full') !== 'hidden'));
  const leftSegments = $derived(visible.filter((segment) => segment.side === 'left'));
  const rightSegments = $derived(visible.filter((segment) => segment.side === 'right'));

  function runAction(action: SegmentAction | null) {
    if (action === 'open-update') onOpenUpdate();
  }

  function shownText(segment: StatusSegment): string {
    return modes[segment.id] === 'compact' ? (segment.compactText ?? segment.text) : segment.text;
  }

  const TONE_CLASS: Record<StatusSegment['tone'], string> = {
    normal: 'iris-status-tone-normal',
    dim: 'iris-status-tone-dim',
    ok: 'iris-status-tone-ok',
    warn: 'iris-status-tone-warn',
    danger: 'iris-status-tone-danger',
    accent: 'iris-status-tone-accent',
  };
</script>

{#snippet segmentBody(segment: StatusSegment)}
  {#if segment.icon}
    <StatusBarIcon name={segment.icon} />
  {/if}
  <!-- The full text is always available to assistive technology, whatever is drawn. -->
  <span class="sr-only">{segment.label}: {segment.text}</span>
  {#if shownText(segment)}
    <span class="whitespace-nowrap" aria-hidden="true">{shownText(segment)}</span>
  {/if}
  {#if segment.meter !== null}
    <span class="iris-status-meter" aria-hidden="true">
      <span class="iris-status-meter-fill" style="width: {segment.meter}%"></span>
    </span>
  {/if}
{/snippet}

{#snippet segmentItem(segment: StatusSegment)}
  {#if segment.action}
    <button
      type="button"
      class="iris-status-segment iris-status-action {TONE_CLASS[segment.tone]}"
      title={segment.tooltip}
      data-segment={segment.id}
      data-mode={modes[segment.id] ?? 'full'}
      onclick={() => runAction(segment.action)}
    >
      {@render segmentBody(segment)}
    </button>
  {:else}
    <span
      class="iris-status-segment {TONE_CLASS[segment.tone]}"
      title={segment.tooltip}
      data-segment={segment.id}
      data-mode={modes[segment.id] ?? 'full'}
    >
      {@render segmentBody(segment)}
    </span>
  {/if}
{/snippet}

<footer
  class="iris-statusbar {density === 'compact' ? 'iris-statusbar-compact' : ''}"
  aria-label="Status bar"
  bind:clientWidth={barWidth}
>
  <div class="iris-statusbar-side">
    {#each leftSegments as segment (segment.id)}
      {@render segmentItem(segment)}
    {/each}
  </div>
  <div class="iris-statusbar-side iris-statusbar-side-end">
    {#each rightSegments as segment (segment.id)}
      {@render segmentItem(segment)}
    {/each}
  </div>
</footer>
