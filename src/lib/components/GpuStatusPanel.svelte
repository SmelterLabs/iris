<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { viewport } from '../compactViewport.svelte';
  import { portal } from '../menuKeys';
  import { gpuGb, gpuMemoryPercent, gpuTone, type GpuDevice, type GpuHost } from '../gpuStatus';
  import {
    applyLocalModel,
    canUnload,
    listLoadedModels,
    LOCAL_MODEL_CHECKING,
    planLocalModel,
    type LocalModelEntry,
    type LocalModelPlan,
    type LocalModelProgress,
  } from '../localModels';
  import { modelAccessibleName } from '../modelDisplay';
  import { listenEvent } from '../transport';
  import LocalModelConfirm from './LocalModelConfirm.svelte';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * GPU readings of the connected hosts and, under each host, the local models Iris manages
   * that are loaded there, each with Unload. Nothing reported says which card a model sits on
   * (readings are per device, not per process, and a model's saved commands name no device),
   * so the models are listed once per host and never under a card.
   */
  interface Props {
    id: string;
    anchor: HTMLButtonElement;
    hosts: readonly GpuHost[];
    readings: Record<string, GpuDevice[]>;
    /** The configured profiles. A host's loaded models are read through its own profiles only. */
    agents?: readonly { id: string; hostId: string }[];
    /** The profile of the chat in view, preferred when several profiles share one model server. */
    preferredAgentId?: string | null;
    /** Read a host's GPUs again now: its memory has just been freed. */
    onRefresh?: (hostId: string) => void;
    onClose: (restoreFocus: boolean) => void;
  }
  let { id, anchor, hosts, readings, agents = [], preferredAgentId = null, onRefresh, onClose }: Props = $props();
  let panel = $state<HTMLDivElement>();
  /** Loaded managed models by host. A host without an entry has none, or cannot say. */
  let loaded = $state<Record<string, LocalModelEntry[]>>({});
  let busy = $state<{ hostId: string; agentId: string } | null>(null);
  let progress = $state('');
  let pending = $state<{ hostId: string; entry: LocalModelEntry; plan: LocalModelPlan } | null>(null);
  let failure = $state<{ hostId: string; message: string } | null>(null);
  let cancelButton = $state<HTMLButtonElement | null>(null);
  let alive = true;
  const reads = new Map<string, number>();
  const modelKey = (entry: LocalModelEntry) => `${entry.agentId}\n${entry.binding.endpointId}\n${entry.binding.model}`;
  const agentsOf = (hostId: string) => agents.filter((agent) => agent.hostId === hostId).map((agent) => agent.id);
  // Host health and the profile list are replaced on every refresh; only a change of who is
  // shown reads the loaded models again.
  const scope = $derived(hosts.map((host) => `${host.hostId}=${agentsOf(host.hostId).join(',')}`).join(';'));

  async function refreshLoaded(hostId: string) {
    const turn = (reads.get(hostId) ?? 0) + 1;
    reads.set(hostId, turn);
    const ids = agentsOf(hostId);
    const rows = ids.length ? await listLoadedModels(ids, preferredAgentId) : [];
    if (alive && reads.get(hostId) === turn) loaded = { ...loaded, [hostId]: rows };
  }

  $effect(() => {
    void scope;
    untrack(() => { for (const host of hosts) void refreshLoaded(host.hostId); });
  });

  $effect(() => { if (pending && !busy) cancelButton?.focus(); });

  async function requestUnload(hostId: string, entry: LocalModelEntry) {
    if (busy || pending) return;
    busy = { hostId, agentId: entry.agentId };
    failure = null;
    progress = LOCAL_MODEL_CHECKING;
    try {
      const plan = await planLocalModel(entry, true);
      if (alive) pending = { hostId, entry, plan };
    } catch (err) {
      failure = { hostId, message: String(err) };
      void refreshLoaded(hostId);
    } finally { busy = null; progress = ''; }
  }

  async function confirmUnload() {
    if (!pending || busy) return;
    const { hostId, entry, plan } = pending;
    pending = null;
    busy = { hostId, agentId: entry.agentId };
    progress = LOCAL_MODEL_CHECKING;
    try { await applyLocalModel(entry, plan); }
    catch (err) { failure = { hostId, message: String(err) }; }
    finally {
      busy = null;
      progress = '';
      // Whatever happened, show what is loaded and how much memory is in use now.
      onRefresh?.(hostId);
      await refreshLoaded(hostId);
      if (alive) panel?.focus();
    }
  }
  let placement = $state({ right: 8, bottom: 32, width: 320, maxHeight: 240 });
  const supported = $derived(hosts.filter((host) => readings[host.hostId]?.length));
  const loading = $derived(hosts.some((host) => readings[host.hostId] === undefined));

  function reposition() {
    // Above the status bar there is room; on a phone the panel takes the foot of the screen.
    if (viewport.compact) {
      placement = { width: window.innerWidth - 16, right: 8, bottom: 8, maxHeight: window.innerHeight - 16 };
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const width = Math.max(1, Math.min(340, window.innerWidth - 16));
    const bottom = window.innerHeight - rect.top + 6;
    placement = {
      width,
      right: Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 8)),
      bottom,
      maxHeight: Math.max(1, rect.top - 14),
    };
  }

  onMount(() => {
    reposition();
    panel?.focus();
    const outside = (event: PointerEvent) => {
      // An unload in progress keeps its panel, so its outcome is seen.
      if (busy) return;
      if (event.target instanceof Node && !anchor.contains(event.target) && !panel?.contains(event.target)) {
        onClose(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (pending && !busy) { pending = null; panel?.focus(); }
      else if (!busy) onClose(true);
    };
    let stopProgress: (() => void) | undefined;
    if (agents.length) {
      void listenEvent<LocalModelProgress>('iris://local-model-progress', ({ payload }) => {
        if (busy && payload.agentId === busy.agentId) progress = `${payload.phase}…`;
      }).then((stop) => { if (alive) stopProgress = stop; else stop(); }).catch(() => { /* The step names are a nicety. */ });
    }
    window.addEventListener('resize', reposition);
    window.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reposition) : null;
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    return () => {
      alive = false;
      stopProgress?.();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      observer?.disconnect();
    };
  });
</script>

<div
  {id}
  bind:this={panel}
  use:portal
  role="dialog"
  aria-label="GPU status across connected hosts"
  tabindex="-1"
  data-phone-ui
  class="iris-float gpu-panel fixed z-[60] text-xs iris-text"
  style="right: {placement.right}px; bottom: {placement.bottom}px; width: {placement.width}px; max-height: {placement.maxHeight}px;"
>
  <div class="flex items-center justify-between gap-2">
    <h2 class="font-medium iris-ink">GPU status</h2>
    <button type="button" class="iris-wash-hover iris-focus-ring rounded px-2 py-1 iris-muted" onclick={() => onClose(true)}>Close</button>
  </div>
  {#each supported as host (host.hostId)}
    {@const models = loaded[host.hostId] ?? []}
    {@const working = busy?.hostId === host.hostId}
    <section class="gpu-host">
      <h3 class="font-medium iris-muted">{host.name}</h3>
      {#each readings[host.hostId] as device (device.index)}
        {@const tone = gpuTone(device)}
        {@const memoryPercent = gpuMemoryPercent(device)}
        <div class="gpu-device">
          <div class="flex items-start justify-between gap-2">
            <span class="iris-ink">{device.name} <span class="iris-dim">#{device.index}</span></span>
            <span class="whitespace-nowrap font-mono"><span class="sr-only">Utilization </span>{device.utilization}%</span>
          </div>
          <div class="flex justify-between gap-2 iris-dim">
            <span>VRAM</span>
            <span class="font-mono" class:gpu-warn={tone === 'warn'} class:gpu-danger={tone === 'danger'}>{gpuGb(device.memoryUsedBytes)}/{gpuGb(device.memoryTotalBytes)} GB</span>
          </div>
          <div
            class="gpu-memory"
            role="meter"
            aria-label={`${host.name}, ${device.name} #${device.index} video memory`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={memoryPercent}
          >
            <div class="gpu-fill" class:gpu-warn={tone === 'warn'} class:gpu-danger={tone === 'danger'} style:width={`${memoryPercent}%`}></div>
          </div>
          {#if device.temperature !== null}
            <p class="iris-dim">Temperature <span class="font-mono">{device.temperature}°C</span></p>
          {/if}
        </div>
      {/each}
      {#if models.length}
        <div class="gpu-models" role="group" aria-label={`Loaded models on ${host.name}`}>
          <h4 class="iris-dim">Loaded models</h4>
          {#each models as entry (modelKey(entry))}
            <div class="flex items-center justify-between gap-2" data-loaded-model={entry.binding.model}>
              <ModelLabel model={entry.binding.model} provider={entry.binding.endpointId} size="dense" class="min-w-0 iris-ink" />
              {#if canUnload(entry)}
                <button
                  type="button"
                  class="iris-control shrink-0 px-2 py-1 text-[10px]"
                  disabled={busy !== null || pending !== null}
                  aria-label={`Unload ${modelAccessibleName(entry.binding.model, { provider: entry.binding.endpointId })}`}
                  onclick={() => requestUnload(host.hostId, entry)}
                >Unload</button>
              {:else}
                <span class="shrink-0 text-[10px] iris-dim" title="Add a stop command under Local commands to unload this model from Iris.">No stop command</span>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
      {#if working}
        <p class="iris-ink" role="status" aria-live="polite" data-testid="gpu-model-status">{progress}</p>
      {:else if failure?.hostId === host.hostId}
        <p class="iris-tint-err rounded-lg p-2" role="alert">{failure.message}</p>
      {/if}
      {#if pending?.hostId === host.hostId && !busy}
        <LocalModelConfirm
          entry={pending.entry}
          plan={pending.plan}
          bind:cancelButton
          class="gpu-confirm"
          onCancel={() => { pending = null; panel?.focus(); }}
          onConfirm={confirmUnload}
        />
      {/if}
    </section>
  {/each}
  {#if loading}
    <p class="iris-dim">Reading connected GPUs…</p>
  {:else if !supported.length}
    <p class="iris-dim">No supported GPUs reported.</p>
  {/if}
</div>

<style>
  .gpu-panel { padding: 0.65rem 0.8rem; overflow-y: auto; }
  .gpu-host { margin-top: 0.65rem; }
  .gpu-device { display: grid; gap: 0.25rem; padding: 0.45rem 0; }
  .gpu-models { display: grid; gap: 0.3rem; padding: 0.25rem 0 0.45rem; }
  .gpu-panel :global(.gpu-confirm) { padding: 0.5rem 0; border-top: 1px solid var(--glass-hairline); }
  .gpu-memory { height: 0.35rem; border-radius: 999px; background: var(--accent-soft); overflow: hidden; }
  .gpu-fill { height: 100%; border-radius: inherit; background: var(--accent); }
  .gpu-warn { color: var(--warn-ink); }
  .gpu-danger { color: var(--err-ink); }
  .gpu-fill.gpu-warn { background: var(--warn); }
  .gpu-fill.gpu-danger { background: var(--err); }
</style>
