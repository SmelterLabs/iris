<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { createGpuPoller, describeGpu, getHostGpus, GPU_IDLE_INTERVAL_MS, GPU_STREAMING_INTERVAL_MS, type GpuDevice, type GpuHost } from '../gpuStatus';
  import GpuStatusPanel from './GpuStatusPanel.svelte';
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';
  import { describeContextUsage } from '../contextUsage';
  import { statusBarMenuItems } from '../contextMenus/statusBar';
  import {
    DASH,
    cacheNextChangeDelayMs,
    describeBehind,
    describeCache,
    describeHermesVersion,
    describeMessageCount,
    describeRate,
    describeTurnTokens,
    describeUpdate,
    describeVersion,
    resolveSegmentModes,
    toggleHiddenStatusItem,
    usageFiguresText,
    type ProviderUsageSummary,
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
  import LabIcon from './LabIcon.svelte';
  import StatusBarIcon from './StatusBarIcon.svelte';

  /**
   * The bar along the bottom of the window: session figures on the left, version on the right.
   *
   * It renders a list of segments and knows nothing about what each one means. A segment is
   * described by one function in `statusBar.ts`; to add an item, write its `describe…`
   * function, add it to `segments` below and give it a place in `COLLAPSE_STEPS`.
   *
   * The cache timer fires only when the countdown text changes. GPU readings are polled
   * independently, only while the bar and window are visible and focused.
   */
  interface Props {
    density: SessionDensity;
    /** Session figures are shown only while a session is in view. */
    sessionActive: boolean;
    metrics: SessionMetricsView | null;
    runUsage?: RunUsage | null;
    lastUsage: RunUsage | null;
    sessionModel: string | null;
    liveRate: TurnRate | null;
    lastRate: TurnRate | null;
    streaming: boolean;
    /** Messages in the session in view; null leaves the item off the bar. */
    messageCount?: number | null;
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
    /** Ids of the items the user took off the bar (`HIDEABLE_STATUS_ITEMS`). */
    hiddenItems?: readonly string[];
    /** Save a new choice of hidden items. Without it the menu offers no show or hide. */
    onHiddenItemsChange?: ((next: string[]) => void) | null;
    /** Whether the optional right-side provider account usage strip is enabled. */
    showAccountUsage?: boolean;
    /** Summarized provider account usage entries (from gateway account pool). */
    accountUsage?: readonly ProviderUsageSummary[];
    /** Whether a manual refresh of account usage is in flight. */
    refreshingAccountUsage?: boolean;
    /** Manually refresh provider account usage. */
    onRefreshAccountUsage?: (() => void) | null;
    gpuHostId?: string | null;
    gpuHosts?: readonly GpuHost[];
    gpuFocused?: boolean;
    /** The configured profiles: the GPU panel lists each host's loaded local models through them. */
    gpuAgents?: readonly { id: string; hostId: string }[];
    /** The profile of the chat in view, preferred when several profiles share one model server. */
    gpuAgentId?: string | null;
  }

  let {
    density,
    sessionActive,
    metrics,
    runUsage = null,
    lastUsage,
    sessionModel,
    liveRate,
    lastRate,
    streaming,
    messageCount = null,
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
    hiddenItems = [],
    onHiddenItemsChange = null,
    showAccountUsage = false,
    accountUsage = [],
    refreshingAccountUsage = false,
    onRefreshAccountUsage = null,
    gpuHostId = null,
    gpuHosts = [],
    gpuFocused = true,
    gpuAgents = [],
    gpuAgentId = null,
  }: Props = $props();

  const accountUsageVisible = $derived(
    showAccountUsage && !hiddenItems.includes('account-usage'),
  );

  let gpuReadings = $state<Record<string, GpuDevice[]>>({});
  let gpuOpen = $state(false);
  let gpuTrigger = $state<HTMLButtonElement | null>(null);
  let pageVisible = $state(typeof document === 'undefined' || !document.hidden);
  const gpuPanelId = $props.id();
  const gpuEnabled = $derived(!hiddenItems.includes('gpu') && gpuHostId !== null);
  const gpuTargets = $derived(
    gpuEnabled && gpuHostId
      ? [...new Set([gpuHostId, ...(gpuOpen ? gpuHosts.map((host) => host.hostId) : [])])]
      : [],
  );
  const gpuSegment = $derived(gpuHostId
    ? describeGpu(gpuReadings[gpuHostId] ?? [], gpuOpen || gpuHosts.some((host) => host.hostId !== gpuHostId))
    : null);
  const gpuPoller = createGpuPoller(getHostGpus, (hostId, devices) => {
    gpuReadings = { ...gpuReadings, [hostId]: devices };
  });

  $effect(() => {
    const targets = gpuTargets;
    untrack(() => {
      const entries = Object.entries(gpuReadings);
      const retained = entries.filter(([id]) => targets.includes(id));
      if (retained.length !== entries.length) gpuReadings = Object.fromEntries(retained);
    });
    gpuPoller.setTargets(
      gpuFocused && pageVisible && gpuFits ? targets : [],
      streaming ? GPU_STREAMING_INTERVAL_MS : GPU_IDLE_INTERVAL_MS,
    );
  });

  function closeGpuPanel(restoreFocus: boolean) {
    gpuOpen = false;
    if (restoreFocus) gpuTrigger?.focus();
  }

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
    gpuPoller.setTargets([], GPU_IDLE_INTERVAL_MS);
  });

  const allSegments = $derived.by<StatusSegment[]>(() => {
    const list: Array<StatusSegment | null> = [];
    if (sessionActive) {
      const session = { metrics, lastUsage, sessionModel };
      list.push(
        describeCache(session, now),
        describeTurnTokens(runUsage, lastUsage, streaming),
        describeRate({ live: liveRate, last: lastRate, streaming }),
        describeMessageCount(messageCount),
      );
    }
    list.push(gpuSegment);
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

  // What the user hid is left out before the bar decides what fits.
  const segments = $derived(allSegments.filter((segment) => !hiddenItems.includes(segment.id)));

  /**
   * What a right-click on the bar offers (`contextMenus/statusBar.ts`). The copied figures
   * still start with the context window, which is drawn as the ring in the composer.
   */
  function barMenu(): MenuEntry[] {
    const context = sessionActive
      ? `Context window: ${describeContextUsage({ metrics, lastUsage, sessionModel }).summary}`
      : '';
    const usage = [context, usageFiguresText(allSegments)].filter(Boolean).join('\n');
    const change = onHiddenItemsChange;
    return statusBarMenuItems(
      { usage, hidden: hiddenItems },
      {
        copyUsage: () => copyText(usage).catch(() => {}),
        toggleItem: change ? (id) => change(toggleHiddenStatusItem(hiddenItems, id)) : null,
      },
    );
  }

  const modes = $derived(resolveSegmentModes(segments, barWidth));
  const gpuFits = $derived(modes.gpu !== 'hidden');
  const visible = $derived(segments.filter((segment) => (modes[segment.id] ?? 'full') !== 'hidden'));
  const leftSegments = $derived(visible.filter((segment) => segment.side === 'left'));
  const rightSegments = $derived(visible.filter((segment) => segment.side === 'right'));

  $effect(() => {
    if (!gpuEnabled || !gpuSegment || !gpuFits) gpuOpen = false;
  });

  const tooltipId = `${gpuPanelId}-tooltip`;
  let hovered = $state(false);
  let focused = $state(false);
  let dismissed = $state(false);
  const showDetails = $derived((hovered || focused) && !dismissed);

  function dismissOnEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && showDetails) dismissed = true;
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
  {#if segment.icon && segment.id !== 'gpu'}
    <StatusBarIcon name={segment.icon} />
  {/if}
  <!-- The full text is always available to assistive technology, whatever is drawn. -->
  <span class="sr-only">{segment.label}: {segment.text.trim()}</span>
  {#if shownText(segment)}
    <span class="whitespace-nowrap" aria-hidden="true">{shownText(segment)}</span>
  {/if}
  {#if segment.id === 'gpu'}
    <StatusBarIcon name="chevron-up" />
  {/if}
{/snippet}

{#snippet segmentItem(segment: StatusSegment)}
  {#if segment.action === 'open-gpus'}
    <button
      type="button"
      bind:this={gpuTrigger}
      class="iris-status-segment iris-status-action iris-focus-ring {TONE_CLASS[segment.tone]}"
      data-segment={segment.id}
      data-mode={modes[segment.id] ?? 'full'}
      aria-expanded={gpuOpen}
      aria-haspopup="dialog"
      aria-controls={gpuOpen ? gpuPanelId : undefined}
      title={segment.tooltip}
      onclick={() => (gpuOpen = !gpuOpen)}
    >
      {@render segmentBody(segment)}
    </button>
  {:else if segment.action === 'show-details'}
    <span
      role="presentation"
      class="inline-flex shrink-0"
      onpointerenter={() => { hovered = true; dismissed = false; }}
      onpointerleave={() => { hovered = false; }}
    >
      <button
        type="button"
        class="iris-status-segment details-trigger {TONE_CLASS[segment.tone]}"
        aria-describedby={tooltipId}
        data-segment={segment.id}
        data-mode={modes[segment.id]}
        onfocus={() => { focused = true; dismissed = false; }}
        onblur={() => { focused = false; }}
        onclick={() => { dismissed = false; }}
      >
        {@render segmentBody(segment)}
      </button>
      <span
        id={tooltipId}
        role="tooltip"
        hidden={!showDetails}
        class:iris-float={showDetails}
        class="details-tip"
      >{segment.tooltip}</span>
    </span>
  {:else if segment.action === 'open-update'}
    <button
      type="button"
      class="iris-status-segment iris-status-action {TONE_CLASS[segment.tone]}"
      title={segment.tooltip}
      data-segment={segment.id}
      data-mode={modes[segment.id] ?? 'full'}
      onclick={onOpenUpdate}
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

<svelte:window onkeydown={dismissOnEscape} />
<svelte:document onvisibilitychange={() => (pageVisible = !document.hidden)} />

<footer
  class="iris-statusbar {density === 'compact' ? 'iris-statusbar-compact' : ''}"
  aria-label="Status bar"
  bind:clientWidth={barWidth}
  use:menuTarget={{ label: 'Status bar', exclusive: true, items: barMenu }}
>
  <div class="iris-statusbar-side">
    {#each leftSegments as segment (segment.id)}
      {@render segmentItem(segment)}
    {/each}
  </div>
  <div class="iris-statusbar-side iris-statusbar-side-end">
    {#if accountUsageVisible}
      <div
        class="iris-status-segment iris-status-tone-normal"
        data-segment="account-usage"
        data-account-usage-strip
        aria-label="Provider account usage"
      >
        <span class="iris-dim">Used</span>
        {#if accountUsage.length === 0}
          <span class="iris-dim" title="No provider usage data reported">{DASH}</span>
        {:else}
          {#each accountUsage as item (item.provider)}
            <span
              class="inline-flex items-center gap-1 whitespace-nowrap"
              title={item.tooltip}
              data-account-usage-provider={item.provider}
            >
              <LabIcon icon={item.icon} label={item.name} />
              <span class="font-mono text-[10.5px]">
                {item.percent !== null ? `${item.percent}%` : (item.statusLabel ?? DASH)}
              </span>
            </span>
          {/each}
        {/if}
        {#if onRefreshAccountUsage}
          <button
            type="button"
            class="iris-wash-hover iris-focus-ring inline-flex h-4 w-4 items-center justify-center rounded iris-dim"
            aria-label="Refresh account usage"
            title="Refresh account usage"
            data-refresh-account-usage
            disabled={refreshingAccountUsage}
            onclick={() => onRefreshAccountUsage?.()}
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              class={refreshingAccountUsage ? 'animate-spin' : ''}
              aria-hidden="true"
            >
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
              <path d="M13.5 2.5v2.75h-2.75" />
            </svg>
          </button>
        {/if}
      </div>
    {/if}
    {#each rightSegments as segment (segment.id)}
      {@render segmentItem(segment)}
    {/each}
  </div>
</footer>

{#if gpuOpen && gpuTrigger}
  <GpuStatusPanel
    id={gpuPanelId}
    anchor={gpuTrigger}
    hosts={gpuHosts}
    readings={gpuReadings}
    agents={gpuAgents}
    preferredAgentId={gpuAgentId}
    onRefresh={(hostId) => gpuPoller.refresh(hostId)}
    onClose={closeGpuPanel}
  />
{/if}

<style>
  /* The two sides still clip independently. Let the tooltip extend above the bar. */
  .iris-statusbar {
    position: relative;
    overflow: visible;
  }

  .details-trigger:focus-visible {
    outline: 2px solid var(--glass-input-focus);
    outline-offset: -1px;
  }

  .details-tip {
    position: absolute;
    bottom: 100%;
    left: min(10rem, 25%);
    max-width: 72%;
    padding: 0.5rem 0.75rem;
    white-space: pre-line;
    line-height: 1.5;
    color: var(--text);
  }

  /* Keep the tooltip open across the few pixels between the button and the bar edge. */
  .details-tip::after {
    content: '';
    position: absolute;
    inset: 100% 0 auto;
    height: 0.25rem;
  }
</style>
