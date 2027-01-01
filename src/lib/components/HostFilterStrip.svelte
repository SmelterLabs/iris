<script lang="ts">
  /**
   * The header's host selection: a muted "Hosts" label, an All pill, then one pill per host
   * with its live status. Exactly one pill is active. The host pills scroll sideways in their
   * own slot when they do not fit; the All pill stays put. The label names the group for
   * assistive technology, is not focusable, and is the first thing to go in a narrow window.
   */
  import { toggleHostFilter } from '../hostFilter';
  import type { HostHealthStatus } from '../types';
  import OverflowRow from './OverflowRow.svelte';

  interface Props {
    /** Live status of each host, in the order the hosts are configured. */
    hosts: HostHealthStatus[];
    /** The selected host id, or null for All hosts. */
    hostFilter: string | null;
    /** Number of configured hosts, shown until their status has loaded. Null before startup. */
    configuredCount: number | null;
    onHostFilterChange: (hostId: string | null) => void;
  }

  let { hosts, hostFilter, configuredCount, onHostFilterChange }: Props = $props();

  const labelId = $props.id();
  // Until the hosts have reported, the strip shows a "Hosts: N" pill, which is its own label.
  const labelled = $derived(hosts.length > 0);

  function hostDotClass(h: HostHealthStatus): string {
    if (!h.online) return 'iris-dot-err';
    if (h.status === 'ok') return 'iris-dot-ok';
    return 'iris-dot-warn';
  }

  /** What a serving gateway reports as wrong, for the tooltip of its amber dot. */
  function hostIssuesText(h: HostHealthStatus): string {
    const issues = h.issues ?? [];
    if (!h.online || issues.length === 0) return '';
    return ` · Serving, with ${issues.length === 1 ? 'one problem' : `${issues.length} problems`} a restart will not fix: ${issues.join('; ')}`;
  }
</script>

<div
  class="flex min-w-0 flex-1 items-center gap-1.5"
  role="group"
  aria-labelledby={labelled ? labelId : undefined}
  aria-label={labelled ? undefined : 'Hosts'}
  data-host-filter
>
{#if labelled}
  <!-- Hidden below the `lg` width; a hidden element still names the group. -->
  <span id={labelId} class="hidden shrink-0 select-none text-scaled-[10.5px] iris-dim lg:inline" data-host-filter-label>
    Hosts
  </span>
{/if}

<button
  type="button"
  class="iris-tap shrink-0 px-2.5 py-0.5 {hostFilter === null ? 'iris-pill-active' : 'iris-pill'}"
  aria-pressed={hostFilter === null}
  title="Show agents and sessions from every host"
  onclick={() => onHostFilterChange(null)}
>
  All
</button>

{#if hosts.length > 0}
  <OverflowRow label="Configured hosts" revealKey={hostFilter} centered>
    {#each hosts as h (h.hostId)}
      <button
        type="button"
        class="iris-tap inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2 py-0.5 sm:px-2.5 {hostFilter ===
        h.hostId
          ? 'iris-pill-active'
          : 'iris-pill'}"
        aria-pressed={hostFilter === h.hostId}
        data-overflow-current={hostFilter === h.hostId ? '' : undefined}
        onclick={() => onHostFilterChange(toggleHostFilter(hostFilter, h.hostId))}
        title="{h.name} ({h.baseUrl}) — {h.status}{h.version ? ` v${h.version}` : ''}{h.error ? ` · ${h.error}` : ''}{hostIssuesText(h)}"
      >
        <span class="h-1.5 w-1.5 rounded-full {hostDotClass(h)}"></span>
        <span>{h.name}</span>
        {#if h.online}
          <span class="hidden font-mono text-scaled-[10px] iris-dim md:inline">{h.latencyMs}ms</span>
        {:else}
          <span class="text-scaled-[10px]" style="color: var(--err-ink);">offline</span>
        {/if}
      </button>
    {/each}
  </OverflowRow>
{:else if configuredCount !== null}
  <span class="iris-pill shrink-0 px-2.5 py-0.5 iris-dim">
    Hosts: {configuredCount}
  </span>
{/if}
</div>
