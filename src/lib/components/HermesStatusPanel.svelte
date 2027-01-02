<script lang="ts">
  import {
    formatChannelStatus,
    formatHermesVersionTag,
    orderHermesHosts,
    type HermesUpdate,
  } from '../hermesUpdates.svelte';
  import type { HostHealthStatus } from '../types';
  import StatusBarPanel from './StatusBarPanel.svelte';

  /**
   * Status bar popover listing every configured gateway's running Hermes version and
   * commits behind `stable` and `main` (primary/local gateway first).
   */
  interface Props {
    id: string;
    anchor: HTMLElement;
    hosts: readonly HostHealthStatus[];
    updates: Readonly<Record<string, HermesUpdate | null>>;
    primaryHostId?: string | null;
    onOpenGateways?: (() => void) | null;
    onClose: (restoreFocus: boolean) => void;
  }

  let {
    id,
    anchor,
    hosts,
    updates,
    primaryHostId = null,
    onOpenGateways = null,
    onClose,
  }: Props = $props();

  const orderedHosts = $derived(orderHermesHosts(hosts, primaryHostId));

  const CHANNEL_TONE = {
    ok: 'iris-status-tone-ok',
    normal: 'iris-ink',
    dim: 'iris-dim',
  } as const;

  function openGateways() {
    onClose(false);
    onOpenGateways?.();
  }
</script>

<StatusBarPanel
  {id}
  {anchor}
  title="Hermes status"
  label="Hermes version and update status across gateways"
  {onClose}
>
  {#if orderedHosts.length > 0}
    <div class="hermes-host-list">
      {#each orderedHosts as host (host.hostId)}
        {@const update = host.online ? (updates[host.hostId] ?? null) : null}
        {@const version = host.online ? (formatHermesVersionTag(host.version) ?? '—') : 'Offline'}
        {@const stable = formatChannelStatus(update?.stable, 'stable')}
        {@const main = formatChannelStatus(update?.main, 'main')}
        {@const singleChannel = Boolean(
          update && ((update.stable && !update.main) || (!update.stable && update.main)),
        )}
        <section class="hermes-host" data-hermes-host={host.hostId}>
          <div class="flex items-center justify-between gap-2">
            <div class="flex min-w-0 items-center gap-1.5">
              <span
                class="h-1.5 w-1.5 shrink-0 rounded-full {host.online ? 'iris-dot-ok' : 'iris-dot-err'}"
                aria-hidden="true"
              ></span>
              <h3 class="truncate font-medium iris-ink">{host.name}</h3>
            </div>
            <span class="shrink-0 font-mono text-scaled-[11px] {host.online ? 'iris-muted' : 'iris-dim'}">
              {version}
            </span>
          </div>
          {#if host.online}
            <dl class="hermes-channels">
              <div class="hermes-channel-row" data-hermes-channel="stable">
                <dt class="iris-dim">Stable</dt>
                <dd class="font-mono text-scaled-[11px] {CHANNEL_TONE[stable.tone]}">{stable.text}</dd>
              </div>
              <div class="hermes-channel-row" data-hermes-channel="main">
                <dt class="iris-dim">Main</dt>
                <dd class="font-mono text-scaled-[11px] {CHANNEL_TONE[main.tone]}">{main.text}</dd>
              </div>
            </dl>
            {#if singleChannel}
              <p class="mt-1 text-scaled-[10.5px] leading-snug iris-dim" data-hermes-single-channel>
                Single-channel check — update bridge plugin for both channels.
              </p>
            {/if}
          {/if}
        </section>
      {/each}
    </div>
  {:else}
    <p class="mt-2 iris-dim">No gateways configured.</p>
  {/if}

  {#if onOpenGateways}
    <div class="hermes-panel-footer">
      <button
        type="button"
        class="iris-wash-hover iris-focus-ring rounded px-1.5 py-1 text-scaled-[11px] iris-muted hover:iris-ink"
        data-hermes-open-gateways
        onclick={openGateways}
      >
        Gateways settings
      </button>
    </div>
  {/if}
</StatusBarPanel>

<style>
  .hermes-host-list {
    margin-top: 0.5rem;
  }

  .hermes-host {
    padding: 0.45rem 0;
  }

  .hermes-host + .hermes-host {
    border-top: 1px solid var(--glass-hairline);
  }

  .hermes-channels {
    display: grid;
    gap: 0.2rem;
    margin: 0.3rem 0 0 0.75rem;
  }

  .hermes-channel-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
  }

  .hermes-channel-row dt,
  .hermes-channel-row dd {
    margin: 0;
  }

  .hermes-panel-footer {
    margin-top: 0.45rem;
    padding-top: 0.4rem;
    border-top: 1px solid var(--glass-hairline);
    display: flex;
    justify-content: flex-end;
  }
</style>
