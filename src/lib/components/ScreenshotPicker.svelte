<script lang="ts">
  import { tick } from 'svelte';
  import { listCaptureTargets, type CaptureTarget } from '../attachmentsIpc';
  import { moveMenuFocus } from '../menuKeys';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    open: boolean;
    onClose: () => void;
    /** Take the picture. The dialog closes first, so it is not in it. */
    onCapture: (target: CaptureTarget) => void;
    /** Replaces the listing for tests. */
    listTargets?: typeof listCaptureTargets;
  }

  let { open, onClose, onCapture, listTargets = listCaptureTargets }: Props = $props();

  let targets = $state<CaptureTarget[] | null>(null);
  let error = $state<string | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let closeEl = $state<HTMLButtonElement | null>(null);
  let returnFocusTo: HTMLElement | null = null;

  const screens = $derived((targets ?? []).filter((t) => t.kind === 'screen'));
  const windows = $derived((targets ?? []).filter((t) => t.kind === 'window'));

  $effect(() => {
    if (!open) {
      returnFocusTo?.focus();
      returnFocusTo = null;
      return;
    }
    returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    targets = null;
    error = null;
    let cancelled = false;
    void tick().then(() => closeEl?.focus());
    listTargets()
      .then(async (found) => {
        if (cancelled) return;
        targets = found;
        await tick();
        listEl?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
      })
      .catch((err) => {
        if (!cancelled) error = err instanceof Error ? err.message : String(err);
      });
    return () => {
      cancelled = true;
    };
  });

  function choose(target: CaptureTarget) {
    // The picture must not show this dialog, and focus must not return to a hidden window.
    returnFocusTo = null;
    onClose();
    onCapture(target);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (listEl) moveMenuFocus(listEl, e);
  }
</script>

{#snippet row(target: CaptureTarget)}
  <button
    type="button"
    role="menuitem"
    class="iris-menu-item"
    data-capture-target="{target.kind}:{target.id}"
    onclick={() => choose(target)}
  >
    <SidebarIcon name={target.kind === 'screen' ? 'screenshot' : 'image'} size={14} class="iris-dim" />
    <span class="min-w-0 flex-1">
      <span class="block truncate text-xs iris-ink">{target.label}</span>
      {#if target.detail}
        <span class="block truncate text-scaled-[10.5px] iris-dim">{target.detail}</span>
      {/if}
    </span>
    <span class="shrink-0 pl-3 font-mono text-scaled-[10px] iris-dim">{target.width}×{target.height}</span>
  </button>
{/snippet}

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    data-screenshot-picker
    onclick={onClose}
    onkeydown={handleKeydown}
  >
    <div
      class="iris-float flex max-h-[80vh] w-full max-w-md flex-col p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="screenshot-picker-title"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-2 flex items-start justify-between gap-3">
        <div>
          <h2 id="screenshot-picker-title" class="text-sm font-semibold iris-ink">Take a screenshot</h2>
          <p class="text-scaled-[11px] iris-dim">Choose what to capture. Iris hides itself while the picture is taken.</p>
        </div>
        <button
          bind:this={closeEl}
          type="button"
          class="iris-wash-hover iris-focus-ring grid size-6 shrink-0 place-items-center rounded iris-dim"
          aria-label="Close"
          title="Close (Esc)"
          onclick={onClose}
        >
          <SidebarIcon name="close" size={12} />
        </button>
      </div>

      <div bind:this={listEl} class="min-h-24 flex-1 overflow-y-auto" role="menu" aria-label="What to capture">
        {#if error}
          <div class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{error}</div>
        {:else if targets === null}
          <div class="iris-skeleton h-20 animate-pulse rounded-lg"></div>
        {:else if targets.length === 0}
          <div class="px-2 py-6 text-center text-xs iris-dim">Nothing can be captured on this computer.</div>
        {:else}
          {#if screens.length > 0}
            <div class="px-2 pb-0.5 pt-1 text-scaled-[10px] font-medium iris-dim">Screens</div>
            {#each screens as target (target.id)}
              {@render row(target)}
            {/each}
          {/if}
          {#if windows.length > 0}
            <div class="px-2 pb-0.5 pt-2 text-scaled-[10px] font-medium iris-dim">Windows</div>
            {#each windows as target (target.id)}
              {@render row(target)}
            {/each}
          {/if}
        {/if}
      </div>
    </div>
  </div>
{/if}
