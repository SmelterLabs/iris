<script lang="ts">
  import { tick } from 'svelte';
  import { describeContextRing, type ClearContextState } from '../contextRing';
  import { portal } from '../menuKeys';
  import type { SessionMetricsView } from '../statusBar';

  /**
   * The context ring beside the composer's Send button.
   *
   * A small ring that fills clockwise with the share of the session's context window in
   * use: calm by default, amber when it is getting full, red when nearly full, empty and
   * muted while the size is not known. Hover or keyboard focus shows the figures in a glass
   * tooltip; a click opens a popover with the same figures and **Clear context**.
   *
   * It draws what it is given. The figures are the ones `App.svelte` already holds for the
   * status bar, so the ring starts no request and no timer.
   */
  interface Props {
    /** The figures of the session in view; null while none are known. */
    metrics: SessionMetricsView | null;
    /** Whether Clear context can run, and the reason shown when it cannot. */
    clear: ClearContextState;
    /** Ask to clear the context. The caller confirms first. */
    onClear: () => void;
    /** Where the focus goes when the popover is dismissed from the keyboard. */
    focusOnClose?: (() => HTMLElement | null) | null;
  }

  let { metrics, clear, onClear, focusOnClose = null }: Props = $props();

  const view = $derived(describeContextRing(metrics));

  /** A share above zero is drawn at least this long, so 1% is told apart from an empty ring. */
  const MIN_ARC = 4;
  const arc = $derived(
    view.percent === null || view.percent <= 0 ? 0 : Math.min(100, Math.max(MIN_ARC, view.percent)),
  );

  const tooltipId = $props.id();
  let buttonEl = $state<HTMLButtonElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  let hovered = $state(false);
  let focused = $state(false);
  let dismissed = $state(false);
  let open = $state(false);
  const showTip = $derived((hovered || focused) && !dismissed && !open);

  const POPOVER_WIDTH = 264;
  const EDGE_GAP = 8;
  const ANCHOR_GAP = 8;
  let place = $state({ left: EDGE_GAP, bottom: EDGE_GAP });

  function reposition() {
    const rect = buttonEl?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - EDGE_GAP * 2);
    // Right edges aligned: the ring sits at the right end of the composer.
    const left = Math.max(EDGE_GAP, Math.min(rect.right - width, window.innerWidth - width - EDGE_GAP));
    place = { left, bottom: Math.max(EDGE_GAP, window.innerHeight - rect.top + ANCHOR_GAP) };
  }

  function close(restoreFocus: boolean) {
    if (!open) return;
    open = false;
    if (restoreFocus) (focusOnClose?.() ?? buttonEl)?.focus();
  }

  function toggle() {
    dismissed = true;
    if (open) {
      close(false);
      return;
    }
    reposition();
    open = true;
    void tick().then(() => panelEl?.focus());
  }

  function requestClear() {
    if (!clear.available) return;
    close(false);
    onClear();
  }

  $effect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || panelEl?.contains(target) || buttonEl?.contains(target)) return;
      close(false);
    };
    const handleKeydown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    // Captured on the window, so Esc closes only this popover.
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('resize', reposition);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeydown, true);
      window.removeEventListener('resize', reposition);
    };
  });

  function dismissTipOnEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && showTip) dismissed = true;
  }
</script>

<svelte:window onkeydown={dismissTipOnEscape} />

<span
  role="presentation"
  class="context-ring relative inline-flex shrink-0"
  data-context-ring
  data-tone={view.tone}
  onpointerenter={() => {
    hovered = true;
    dismissed = false;
  }}
  onpointerleave={() => {
    hovered = false;
  }}
>
  <button
    bind:this={buttonEl}
    type="button"
    class="context-ring-button"
    aria-label={view.label}
    aria-describedby={showTip ? tooltipId : undefined}
    aria-haspopup="dialog"
    aria-expanded={open}
    onfocus={() => {
      focused = true;
      dismissed = false;
    }}
    onblur={() => {
      focused = false;
    }}
    onclick={toggle}
  >
    <svg viewBox="0 0 16 16" class="h-4 w-4" fill="none" stroke="currentColor" aria-hidden="true">
      <circle class="context-ring-track" cx="8" cy="8" r="6" stroke-width="2.2" />
      {#if arc > 0}
        <circle
          class="context-ring-arc"
          cx="8"
          cy="8"
          r="6"
          stroke-width="2.2"
          stroke-linecap="butt"
          pathLength="100"
          stroke-dasharray="{arc} 100"
          transform="rotate(-90 8 8)"
          data-arc={arc}
        />
      {/if}
    </svg>
  </button>
  <span id={tooltipId} role="tooltip" hidden={!showTip} class:iris-float={showTip} class="context-ring-tip"
    >{view.tooltip}</span
  >
</span>

{#if open}
  <div
    bind:this={panelEl}
    role="dialog"
    aria-label="Context window"
    tabindex="-1"
    use:portal
    data-context-popover
    class="iris-float fixed z-[60] flex flex-col gap-2 p-3 text-xs iris-text focus:outline-none"
    style="left: {place.left}px; bottom: {place.bottom}px; width: {POPOVER_WIDTH}px; max-width: calc(100vw - {EDGE_GAP *
      2}px);"
  >
    <div class="flex items-baseline justify-between gap-2">
      <h3 class="text-xs font-semibold iris-ink">Context window</h3>
      <span class="context-ring-figure" data-tone={view.tone}>{view.percentText ?? '—'}</span>
    </div>
    <div class="context-ring-bar" data-tone={view.tone} aria-hidden="true">
      <span style="width: {view.percent ?? 0}%"></span>
    </div>
    <ul class="space-y-0.5 text-[11px] leading-snug iris-muted">
      {#each view.details as line (line)}
        <li class="whitespace-pre-line">{line}</li>
      {/each}
    </ul>
    <div class="iris-hairline-t flex flex-col gap-1.5 pt-2">
      <button
        type="button"
        class="iris-btn-danger px-3 py-1 text-xs font-medium disabled:opacity-50"
        disabled={!clear.available}
        aria-describedby={clear.reason ? `${tooltipId}-why` : undefined}
        onclick={requestClear}
      >
        Clear context
      </button>
      <p id="{tooltipId}-why" class="text-[11px] leading-snug iris-dim">
        {clear.reason ??
          'The agent continues in this session with an empty context window. Earlier messages stay visible.'}
      </p>
    </div>
  </div>
{/if}

<style>
  .context-ring-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.125rem;
    height: 1.125rem;
    border-radius: 9999px;
    color: var(--text-muted);
    cursor: pointer;
  }

  .context-ring[data-tone='calm'] .context-ring-button {
    color: var(--accent);
  }

  .context-ring[data-tone='warn'] .context-ring-button {
    color: var(--warn-ink);
  }

  .context-ring[data-tone='danger'] .context-ring-button {
    color: var(--err-ink);
  }

  .context-ring[data-tone='unknown'] .context-ring-button {
    color: var(--text-dim);
  }

  .context-ring-button:hover {
    filter: brightness(1.15);
  }

  .context-ring-button:focus-visible {
    outline: 2px solid var(--glass-input-focus);
    outline-offset: 2px;
  }

  .context-ring-track {
    opacity: 0.28;
  }

  .context-ring-arc {
    transition: stroke-dasharray 240ms ease;
  }

  .context-ring-tip {
    position: absolute;
    right: 0;
    bottom: calc(100% + 0.4rem);
    z-index: 40;
    width: max-content;
    max-width: 16rem;
    padding: 0.4rem 0.65rem;
    white-space: pre-line;
    font-size: 11px;
    line-height: 1.45;
    color: var(--text);
    pointer-events: none;
  }

  .context-ring-figure {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: var(--text);
  }

  .context-ring-figure[data-tone='warn'] {
    color: var(--warn-ink);
  }

  .context-ring-figure[data-tone='danger'] {
    color: var(--err-ink);
  }

  .context-ring-figure[data-tone='unknown'] {
    color: var(--text-dim);
  }

  .context-ring-bar {
    height: 4px;
    overflow: hidden;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--text-muted) 22%, transparent);
    color: var(--accent);
  }

  .context-ring-bar[data-tone='warn'] {
    color: var(--warn-ink);
  }

  .context-ring-bar[data-tone='danger'] {
    color: var(--err-ink);
  }

  .context-ring-bar > span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: currentColor;
    transition: width 240ms ease;
  }

  @media (prefers-reduced-motion: reduce) {
    .context-ring-arc,
    .context-ring-bar > span {
      transition: none;
    }
  }
</style>
