<script lang="ts">
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import { createGpuPoller, describeGpu, getHostGpus, GPU_IDLE_INTERVAL_MS, GPU_STREAMING_INTERVAL_MS, type GpuDevice, type GpuHost } from '../gpuStatus';
  import AccountUsageList from './AccountUsageList.svelte';
  import GpuStatusPanel from './GpuStatusPanel.svelte';
  import HermesStatusPanel from './HermesStatusPanel.svelte';
  import StatusBarPanel from './StatusBarPanel.svelte';
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';
  import { describeContextUsage } from '../contextUsage';
  import { statusBarMenuItems } from '../contextMenus/statusBar';
  import {
    DASH,
    cacheNextChangeDelayMs,
    describeBehind,
    describeBridgeUpdate,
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
    type SessionMetricsView,
    type StatusSegment,
  } from '../statusBar';
  import { clampTextZoom } from '../textZoom';
  import type { ProviderUsageSummary } from '../accountUsage';
  import { describeHostBridgePlugin } from '../settings/workspace';
  import type {
    CompanionGatewayUpdateBatch,
    DeployStatus,
    HostHealthStatus,
    RunUsage,
    SessionDensity,
    TurnRate,
    UpdateCheckResult,
  } from '../types';
  import {
    formatChannelStatus,
    hermesUpdates,
    orderHermesHosts,
  } from '../hermesUpdates.svelte';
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
   *
   * `asPage` draws the same readings as a page of Settings, for a phone, which has no room for
   * the bar: every item with its name and its details, whatever was taken off the bar, and the
   * state of each gateway.
   */
  interface Props {
    density: SessionDensity;
    asPage?: boolean;
    /** Every configured gateway, for the page. */
    hostStates?: readonly HostHealthStatus[];
    /** Post-update companion gateway hand-off batch journal, if any. */
    bridgeUpdateBatch?: CompanionGatewayUpdateBatch | null;
    /** Open another page of Settings from the page. */
    onOpenSection?: ((id: string) => void) | null;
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
    hermesHostId?: string | null;
    onOpenUpdate: () => void;
    /** Ids of the items the user took off the bar (`HIDEABLE_STATUS_ITEMS`). */
    hiddenItems?: readonly string[];
    /** Save a new choice of hidden items. Without it the menu offers no show or hide. */
    onHiddenItemsChange?: ((next: string[]) => void) | null;
    /** Summarized provider account usage entries (see accountUsage.ts). */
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
    /** App text size in percent; scales the segment collapse width so enlarged text stays readable. */
    appTextSize?: number;
  }

  let {
    density,
    asPage = false,
    hostStates = [],
    bridgeUpdateBatch = null,
    onOpenSection = null,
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
    hermesHostId = null,
    onOpenUpdate,
    hiddenItems = [],
    onHiddenItemsChange = null,
    accountUsage = [],
    refreshingAccountUsage = false,
    onRefreshAccountUsage = null,
    gpuHostId = null,
    gpuHosts = [],
    gpuFocused = true,
    gpuAgents = [],
    gpuAgentId = null,
    appTextSize = 100,
  }: Props = $props();

  const accountUsageVisible = $derived(
    accountUsage.length > 0 && !hiddenItems.includes('account-usage'),
  );

  /** The provider whose accounts are open, and the button that opened them. */
  let usageOpen = $state<{ provider: string; trigger: HTMLButtonElement } | null>(null);
  const usageOpenItem = $derived(
    usageOpen && accountUsageVisible
      ? (accountUsage.find((item) => item.provider === usageOpen?.provider) ?? null)
      : null,
  );
  $effect(() => {
    if (usageOpen && !usageOpenItem) usageOpen = null;
  });

  function toggleUsage(provider: string, trigger: HTMLButtonElement) {
    gpuOpen = false;
    hermesOpen = false;
    usageOpen = usageOpen?.provider === provider ? null : { provider, trigger };
  }

  function closeUsage(restoreFocus: boolean) {
    const trigger = usageOpen?.trigger;
    usageOpen = null;
    if (restoreFocus) trigger?.focus();
  }

  let hermesOpen = $state(false);
  let hermesTrigger = $state<HTMLButtonElement | null>(null);
  let gpuReadings = $state<Record<string, GpuDevice[]>>({});
  let gpuOpen = $state(false);
  let gpuTrigger = $state<HTMLButtonElement | null>(null);
  let pageVisible = $state(typeof document === 'undefined' || !document.hidden);
  const gpuPanelId = $props.id();
  const usagePanelId = `${gpuPanelId}-usage`;
  const hermesPanelId = `${gpuPanelId}-hermes`;
  const gpuEnabled = $derived(asPage || (!hiddenItems.includes('gpu') && gpuHostId !== null));
  const gpuTargets = $derived.by(() => {
    if (!gpuEnabled) return [];
    const all = asPage || gpuOpen ? gpuHosts.map((host) => host.hostId) : [];
    return [...new Set(gpuHostId ? [gpuHostId, ...all] : all)];
  });
  /** The host the item speaks for: that of the open chat. The page takes any that has GPUs. */
  const gpuShownHostId = $derived(
    asPage && !(gpuHostId && gpuReadings[gpuHostId]?.length)
      ? (gpuHosts.find((host) => gpuReadings[host.hostId]?.length)?.hostId ?? gpuHostId)
      : gpuHostId,
  );
  const gpuSegment = $derived(gpuShownHostId
    ? describeGpu(gpuReadings[gpuShownHostId] ?? [], gpuOpen || gpuHosts.some((host) => host.hostId !== gpuShownHostId))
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

  function closeHermesPanel(restoreFocus: boolean) {
    hermesOpen = false;
    if (restoreFocus) hermesTrigger?.focus();
  }

  const orderedHostStates = $derived(orderHermesHosts(hostStates, hermesHostId));
  const resolvedHermesHostId = $derived(
    hermesHostId ??
      orderedHostStates.find((host) => host.online && host.version)?.hostId ??
      orderedHostStates[0]?.hostId ??
      null,
  );
  const primaryHermesUpdate = $derived(
    resolvedHermesHostId ? (hermesUpdates.byHost[resolvedHermesHostId] ?? null) : null,
  );

  // The bar's own reading follows its setting; the page asks when it is opened.
  onMount(() => {
    if (asPage) onRefreshAccountUsage?.();
  });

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
      describeBridgeUpdate(hostStates, bridgeUpdateBatch),
      describeUpdate(deployStatus, updateCheck),
      describeBehind(deployStatus, updateCheck),
      describeHermesVersion(hermesVersion, hermesHostName, primaryHermesUpdate, hostStates.length),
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

  // What the user hid, and what has no figure yet, is left out before the bar decides what fits.
  const segments = $derived(
    allSegments.filter((segment) => !segment.empty && !hiddenItems.includes(segment.id)),
  );

  /**
   * What a right-click on the bar offers (`contextMenus/statusBar.ts`). The copied figures
   * still start with the context window, which is drawn as the ring in the composer.
   */
  function barMenu(): MenuEntry[] {
    const context = sessionActive
      ? `Context window: ${describeContextUsage({ metrics, lastUsage, sessionModel }).summary}`
      : '';
    const usage = [context, usageFiguresText(allSegments)].filter(Boolean).join('\n');
    const changeHidden = onHiddenItemsChange;
    return statusBarMenuItems(
      { usage, hidden: hiddenItems },
      {
        copyUsage: () => copyText(usage).catch(() => {}),
        toggleItem: changeHidden
          ? (id) => changeHidden(toggleHiddenStatusItem(hiddenItems, id))
          : null,
      },
    );
  }

  // The status bar scales up to 150% with app text size; divide available width by the active
  // scale factor (and reserve space for the optional account usage strip when scaled) so
  // `resolveSegmentModes` shortens or hides secondary segments before anything clips.
  const barScale = $derived(Math.min(1.5, clampTextZoom(appTextSize) / 100));
  const usageReservePx = $derived(
    accountUsageVisible && barScale > 1 ? Math.round((accountUsage.length * 58 + 56) * barScale) : 0,
  );
  const effectiveBarWidth = $derived(
    barWidth > 0 ? Math.max(0, Math.round((barWidth - usageReservePx) / barScale)) : barWidth,
  );
  const modes = $derived(resolveSegmentModes(segments, effectiveBarWidth));
  const gpuFits = $derived(asPage || modes.gpu !== 'hidden');
  const visible = $derived(segments.filter((segment) => (modes[segment.id] ?? 'full') !== 'hidden'));
  const leftSegments = $derived(visible.filter((segment) => segment.side === 'left'));
  const rightSegments = $derived(visible.filter((segment) => segment.side === 'right'));

  $effect(() => {
    if (!gpuEnabled || !gpuSegment || !gpuFits) gpuOpen = false;
  });

  $effect(() => {
    if (
      hiddenItems.includes('hermes-version') ||
      !allSegments.some((segment) => segment.id === 'hermes-version') ||
      modes['hermes-version'] === 'hidden'
    ) {
      hermesOpen = false;
    }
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
      onclick={() => {
        hermesOpen = false;
        usageOpen = null;
        gpuOpen = !gpuOpen;
      }}
    >
      {@render segmentBody(segment)}
    </button>
  {:else if segment.action === 'open-hermes'}
    <button
      type="button"
      bind:this={hermesTrigger}
      class="iris-status-segment iris-status-plain-action {TONE_CLASS[segment.tone]}"
      data-segment={segment.id}
      data-mode={modes[segment.id] ?? 'full'}
      aria-expanded={hermesOpen}
      aria-haspopup="dialog"
      aria-controls={hermesOpen ? hermesPanelId : undefined}
      title={segment.tooltip}
      onclick={() => {
        gpuOpen = false;
        usageOpen = null;
        hermesOpen = !hermesOpen;
      }}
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
  {:else if segment.action === 'open-hosts'}
    <button
      type="button"
      class="iris-status-segment iris-status-action {TONE_CLASS[segment.tone]}"
      title={segment.tooltip}
      data-segment={segment.id}
      data-mode={modes[segment.id] ?? 'full'}
      onclick={() => onOpenSection?.('hosts')}
    >
      {@render segmentBody(segment)}
    </button>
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

{#snippet pageRow(segment: StatusSegment)}
  <!-- A tooltip opens with the name of its reading, which the row already shows. -->
  {@const lines = segment.tooltip.split('\n')}
  {@const detail = (lines[0] === segment.label ? lines.slice(1) : lines).join('\n')}
  <div class="py-2.5" data-segment={segment.id}>
    <div class="flex flex-wrap items-baseline justify-between gap-x-3">
      <span class="text-scaled-[13px] iris-ink">{segment.label}</span>
      <span class="text-scaled-[13px] {TONE_CLASS[segment.tone]}">{segment.text.trim()}</span>
    </div>
    <p class="mt-0.5 whitespace-pre-line text-xs leading-relaxed iris-muted [overflow-wrap:anywhere]">{detail}</p>
  </div>
{/snippet}

{#snippet card(title: string, body: Snippet, action: string | null = null, section: string | null = null)}
  <section class="iris-card px-4 py-3" aria-label={title}>
    <div class="flex items-center justify-between gap-3">
      <h2 class="text-scaled-[13px] font-medium iris-ink">{title}</h2>
      {#if action && section && onOpenSection}
        <button type="button" class="iris-control px-3" onclick={() => onOpenSection(section)}>{action}</button>
      {/if}
    </div>
    {@render body()}
  </section>
{/snippet}

{#if asPage}
  {@const update = allSegments.find((segment) => segment.id === 'update')}
  {@const bridgeUpdate = allSegments.find((segment) => segment.id === 'bridge-update')}
  <div class="space-y-3" data-status-page>
    {#if update}
      <button type="button" class="iris-btn-primary w-full px-4 py-2 text-sm" data-segment="update" onclick={onOpenUpdate}>
        Update available
      </button>
    {/if}
    {#if bridgeUpdate}
      {@const tipLines = bridgeUpdate.tooltip.split('\n').slice(1, -1)}
      <button
        type="button"
        class="{bridgeUpdate.tone === 'ok' ? 'iris-tint-ok' : bridgeUpdate.tone === 'danger' ? 'iris-tint-err' : 'iris-tint-warn'} w-full rounded-lg px-4 py-2 text-left text-xs leading-relaxed"
        data-segment="bridge-update"
        title={bridgeUpdate.tooltip}
        onclick={() => (bridgeUpdate.action === 'open-update' ? onOpenUpdate() : onOpenSection?.('hosts'))}
      >
        <div class="font-medium">{bridgeUpdate.text}</div>
        <div class="mt-0.5 opacity-85">
          {#if tipLines.length > 0}
            {tipLines.join(' · ')}
          {:else}
            Open Settings → Gateways to inspect the installed bridge plugin.
          {/if}
        </div>
      </button>
    {/if}

    {#snippet gateways()}
      {#each orderedHostStates as host (host.hostId)}
        {@const bridge = describeHostBridgePlugin(host)}
        {@const hostHermes = host.online ? (hermesUpdates.byHost[host.hostId] ?? null) : null}
        {@const stable = formatChannelStatus(hostHermes?.stable, 'stable')}
        {@const main = formatChannelStatus(hostHermes?.main, 'main')}
        <div class="flex items-baseline gap-2 py-2" data-status-host={host.hostId}>
          <span class="h-2 w-2 shrink-0 rounded-full {host.online ? 'iris-dot-ok' : 'iris-dot-err'}" aria-hidden="true"></span>
          <div class="min-w-0 flex-1 text-scaled-[13px] [overflow-wrap:anywhere]">
            <span class="iris-ink">{host.name}</span>
            <span class="iris-muted">{host.online ? 'Online' : 'Offline'}{host.version ? ` · Hermes ${host.version}` : ''}</span>
            {#if host.online && hostHermes}
              <p class="text-xs leading-relaxed iris-muted" data-status-host-hermes={host.hostId}>
                Stable: {stable.text} · Main: {main.text}
              </p>
            {/if}
            {#each [...(host.error ? [host.error] : []), ...(host.issues ?? [])] as line (line)}
              <p class="text-xs leading-relaxed iris-muted">{line}</p>
            {/each}
            {#if bridge && (bridge.state !== 'unknown' || !host.online)}
              <p class="text-xs leading-relaxed {bridge.tone === 'warn' ? 'iris-status-tone-warn' : 'iris-muted'}" data-status-host-bridge={bridge.state}>
                {bridge.text}{bridge.detail ? ` — ${bridge.detail}` : ''}
              </p>
            {/if}
          </div>
        </div>
      {:else}
        <p class="py-2 text-xs iris-muted">No gateway is set up yet.</p>
      {/each}
    {/snippet}
    {@render card('Gateways', gateways, 'Manage', 'hosts')}

    {#snippet chat()}
      {#if sessionActive}
        <div class="iris-status-rows">
          {#each allSegments.filter((segment) => segment.side === 'left' && segment.id !== 'gpu') as segment (segment.id)}
            {@render pageRow(segment)}
          {/each}
        </div>
      {:else}
        <p class="py-2 text-xs iris-muted">Open a chat to see its figures here.</p>
      {/if}
    {/snippet}
    {@render card('Open chat', chat)}

    {#snippet gpus()}
      {#if gpuSegment}
        <button
          type="button"
          bind:this={gpuTrigger}
          class="iris-control mt-2 flex w-full items-center justify-between gap-3 px-3"
          data-segment="gpu"
          aria-expanded={gpuOpen}
          aria-haspopup="dialog"
          aria-controls={gpuOpen ? gpuPanelId : undefined}
          onclick={() => (gpuOpen = !gpuOpen)}
        >
          <span class={TONE_CLASS[gpuSegment.tone]}>{gpuSegment.text}</span>
          <span class="iris-muted">Details</span>
        </button>
      {:else}
        <p class="py-2 text-xs iris-muted">No connected gateway reports a GPU.</p>
      {/if}
    {/snippet}
    {@render card('GPUs', gpus)}

    {#snippet usage()}
      {#each accountUsage as item (item.provider)}
        <div class="py-2" data-account-usage-provider={item.provider}>
          <div class="flex items-center gap-2 text-scaled-[13px]">
            <LabIcon icon={item.icon} label={item.name} />
            <span class="min-w-0 flex-1 iris-ink">{item.name}</span>
            <span class="iris-text">{item.percent !== null ? `${item.percent}% used` : (item.statusLabel ?? DASH)}</span>
          </div>
          <div class="text-xs iris-muted"><AccountUsageList {item} /></div>
        </div>
      {:else}
        <p class="py-2 text-xs iris-muted">
          {refreshingAccountUsage ? 'Reading the usage…' : 'No provider reports its usage.'}
        </p>
      {/each}
      {#if onRefreshAccountUsage}
        <button
          type="button"
          class="iris-control mt-1 px-3"
          data-refresh-account-usage
          disabled={refreshingAccountUsage}
          onclick={() => onRefreshAccountUsage?.()}
        >
          Refresh
        </button>
      {/if}
    {/snippet}
    {@render card('Account usage', usage, 'Accounts', 'accounts')}

    {#snippet versions()}
      <div class="iris-status-rows">
        {#each allSegments.filter((segment) => segment.side === 'right' && !['update', 'bridge-update', 'gpu'].includes(segment.id)) as segment (segment.id)}
          {@render pageRow(segment)}
        {/each}
      </div>
    {/snippet}
    {@render card('Versions', versions, 'About', 'about')}
  </div>
{:else}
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
        <span class="iris-dim" title="How much of each subscription's limit is used">Used</span>
        {#each accountUsage as item (item.provider)}
          {@const open = usageOpenItem?.provider === item.provider}
          <button
            type="button"
            class="iris-wash-hover iris-focus-ring inline-flex items-center gap-1 whitespace-nowrap rounded px-0.5"
            title={open ? undefined : item.tooltip}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? usagePanelId : undefined}
            data-account-usage-provider={item.provider}
            onclick={(event) => toggleUsage(item.provider, event.currentTarget)}
          >
            <LabIcon icon={item.icon} label={item.name} />
            <span class="font-mono text-scaled-[10.5px] {item.tone && item.tone !== 'normal' ? TONE_CLASS[item.tone] : ''}">
              {item.percent !== null ? `${item.percent}%` : (item.statusLabel ?? DASH)}
            </span>
          </button>
        {/each}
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
{/if}

{#if usageOpen && usageOpenItem}
  <StatusBarPanel id={usagePanelId} anchor={usageOpen.trigger} title={usageOpenItem.name} onClose={closeUsage}>
    <AccountUsageList item={usageOpenItem} />
  </StatusBarPanel>
{/if}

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

{#if hermesOpen && hermesTrigger}
  <HermesStatusPanel
    id={hermesPanelId}
    anchor={hermesTrigger}
    hosts={hostStates}
    updates={hermesUpdates.byHost}
    primaryHostId={resolvedHermesHostId}
    onOpenGateways={onOpenSection ? () => onOpenSection('hosts') : null}
    onClose={closeHermesPanel}
  />
{/if}

<style>
  /* The two sides still clip independently. Let the tooltip extend above the bar. */
  .iris-statusbar {
    position: relative;
    overflow: visible;
  }

  .iris-status-rows > :global(* + *) {
    border-top: 1px solid var(--glass-hairline);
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
