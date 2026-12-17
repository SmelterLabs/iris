<script lang="ts">
  import { onMount } from 'svelte';
  import { portal } from '../menuKeys';
  import { gpuGb, gpuMemoryPercent, gpuTone, type GpuDevice, type GpuHost } from '../gpuStatus';

  interface Props {
    id: string;
    anchor: HTMLButtonElement;
    hosts: readonly GpuHost[];
    readings: Record<string, GpuDevice[]>;
    onClose: (restoreFocus: boolean) => void;
  }
  let { id, anchor, hosts, readings, onClose }: Props = $props();
  let panel = $state<HTMLDivElement>();
  let placement = $state({ right: 8, bottom: 32, width: 320, maxHeight: 240 });
  const supported = $derived(hosts.filter((host) => readings[host.hostId]?.length));
  const loading = $derived(hosts.some((host) => readings[host.hostId] === undefined));

  function reposition() {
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
      if (event.target instanceof Node && !anchor.contains(event.target) && !panel?.contains(event.target)) {
        onClose(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reposition) : null;
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    return () => {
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
  class="iris-float gpu-panel fixed z-[60] text-xs iris-text"
  style="right: {placement.right}px; bottom: {placement.bottom}px; width: {placement.width}px; max-height: {placement.maxHeight}px;"
>
  <div class="flex items-center justify-between gap-2">
    <h2 class="font-medium iris-ink">GPU status</h2>
    <button type="button" class="iris-wash-hover iris-focus-ring rounded px-2 py-1 iris-muted" onclick={() => onClose(true)}>Close</button>
  </div>
  {#each supported as host (host.hostId)}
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
  .gpu-memory { height: 0.35rem; border-radius: 999px; background: var(--accent-soft); overflow: hidden; }
  .gpu-fill { height: 100%; border-radius: inherit; background: var(--accent); }
  .gpu-warn { color: var(--warn-ink); }
  .gpu-danger { color: var(--err-ink); }
  .gpu-fill.gpu-warn { background: var(--warn); }
  .gpu-fill.gpu-danger { background: var(--err); }
</style>
