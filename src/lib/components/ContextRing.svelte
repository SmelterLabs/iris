<script lang="ts">
  import { untrack } from 'svelte';
  import { describeContextUsage } from '../contextUsage';
  import { portal } from '../menuKeys';
  import { computePopoverPlacement, POPOVER_EDGE_GAP } from '../modelPicker';
  import type { SessionMetricsView } from '../statusBar';
  import type { RunUsage } from '../types';

  /**
   * The context-window ring beside the composer's Send button.
   *
   * A borderless button whose outline is drawn clockwise from 12 o'clock for the share of the
   * model's context window in use: green, amber from `CONTEXT_AMBER_PERCENT`, red from
   * `CONTEXT_RED_PERCENT` (`contextUsage.ts`). Hover or keyboard focus shows the figures in a
   * glass popover for as long as the pointer or the focus stays; a click, Enter or Space pins
   * it until Esc, a press outside or a second click.
   *
   * Everything is derived from the props. The ring starts no request and runs no timer.
   */
  interface Props {
    /** The session's figures from the gateway bridge plugin; null until they are known. */
    metrics: SessionMetricsView | null;
    /** Token totals of the session's last turn from the run stream. */
    lastUsage?: RunUsage | null;
    /** The model the session is set to. */
    sessionModel?: string | null;
    /** Open the Environment tab's Context & Usage drill-down. */
    onOpenUsage?: (() => void) | null;
  }

  let { metrics, lastUsage = null, sessionModel = null, onOpenUsage = null }: Props = $props();

  const view = $derived(describeContextUsage({ metrics, lastUsage, sessionModel }));

  /** A share above zero is drawn at least this long, so 1% is told apart from an empty ring. */
  const MIN_ARC = 4;
  const arc = $derived(
    view.percent === null || view.percent <= 0 ? 0 : Math.min(100, Math.max(MIN_ARC, view.percent)),
  );

  const PANEL_WIDTH = 288;
  const panelId = $props.id();

  let rootEl = $state<HTMLSpanElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  let hovered = $state(false);
  let focused = $state(false);
  let pinned = $state(false);
  /** Closed by Esc or a second click while the pointer or the focus is still on the ring. */
  let dismissed = $state(false);
  const shown = $derived(pinned || ((hovered || focused) && !dismissed));

  let place = $state({ right: POPOVER_EDGE_GAP, top: null as number | null, bottom: 0 as number | null, width: PANEL_WIDTH, maxHeight: 320 });

  function reposition() {
    const rect = rootEl?.getBoundingClientRect() ?? null;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const vertical = computePopoverPlacement(rect, viewport, 'above');
    const width = Math.min(PANEL_WIDTH, viewport.width - POPOVER_EDGE_GAP * 2);
    // The popover's right edge follows the ring's, kept inside the window.
    const right = Math.max(
      POPOVER_EDGE_GAP,
      Math.min(viewport.width - (rect?.right ?? viewport.width), viewport.width - width - POPOVER_EDGE_GAP),
    );
    place = { right, top: vertical.top, bottom: vertical.bottom, width, maxHeight: vertical.maxHeight };
  }

  function inside(target: EventTarget | null): boolean {
    const node = target instanceof Node ? target : null;
    return Boolean(node && (rootEl?.contains(node) || panelEl?.contains(node)));
  }

  function enter() {
    hovered = true;
    dismissed = false;
  }

  /** The pointer may cross from the ring to its popover and back without closing it. */
  function leave(event: PointerEvent) {
    if (!inside(event.relatedTarget)) hovered = false;
  }

  function toggle() {
    if (shown && pinned) {
      pinned = false;
      dismissed = true;
    } else {
      pinned = true;
      dismissed = false;
    }
  }

  // While the popover is up it follows the ring: the window resizes, the page scrolls, or the
  // buttons beside the ring change between Send, Steer and Stop.
  $effect(() => {
    if (!shown) return;
    untrack(reposition);
    const onScroll = (event: Event) => {
      if (!panelEl?.contains(event.target as Node | null)) reposition();
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', onScroll, true);
    const row = rootEl?.parentElement;
    const observer = row && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reposition) : null;
    if (row) observer?.observe(row);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', onScroll, true);
      observer?.disconnect();
    };
  });

  $effect(() => {
    if (!shown) return;
    const wasPinned = pinned;
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A pinned popover takes the key; a passing one only steps aside.
      if (wasPinned) {
        event.preventDefault();
        event.stopPropagation();
      }
      pinned = false;
      dismissed = true;
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!wasPinned || inside(event.target)) return;
      // The press may leave the focus on the ring (a drag handle, a control that keeps the
      // focus where it was), so the popover is closed outright, not left to the blur.
      pinned = false;
      dismissed = true;
    };
    window.addEventListener('keydown', onKeydown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeydown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  });
</script>

<span
  bind:this={rootEl}
  role="presentation"
  class="inline-flex shrink-0"
  onpointerenter={enter}
  onpointerleave={leave}
>
  <button
    type="button"
    class="context-ring"
    data-context-ring
    data-level={view.level}
    data-percent={view.percent ?? ''}
    aria-label={view.accessibleName}
    aria-expanded={pinned}
    aria-controls={shown ? panelId : undefined}
    onfocus={() => { focused = true; dismissed = false; }}
    onblur={() => { focused = false; }}
    onclick={toggle}
  >
    <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true">
      <circle class="context-ring-track" cx="9" cy="9" r="6.7" />
      <circle
        class="context-ring-arc"
        cx="9"
        cy="9"
        r="6.7"
        pathLength="100"
        stroke-dasharray="{arc} 100"
        transform="rotate(-90 9 9)"
      />
    </svg>
  </button>
</span>

{#if shown}
  <div
    bind:this={panelEl}
    id={panelId}
    use:portal
    role="group"
    aria-label="Context window usage"
    data-context-popover
    data-pinned={pinned}
    data-level={view.level}
    data-side={place.top === null ? 'above' : 'below'}
    class="iris-float context-ring-panel fixed z-[60] text-xs iris-text"
    style="right: {place.right}px; {place.top === null
      ? `bottom: ${place.bottom}px`
      : `top: ${place.top}px`}; width: {place.width}px;"
    onpointerenter={enter}
    onpointerleave={leave}
  >
   <div class="context-ring-body" style="max-height: {place.maxHeight}px;">
    <p class="text-scaled-[11px] iris-dim">Context window</p>
    <p class="context-ring-headline iris-ink" data-context-headline>
      <span class="context-ring-dot" aria-hidden="true"></span>{view.headline}
    </p>
    {#if view.rows.length > 0}
      <dl class="context-ring-rows">
        {#each view.rows as row (row.label)}
          <dt class="iris-dim">{row.label}</dt>
          <dd class="iris-ink" title={row.exact}>{row.value}</dd>
        {/each}
      </dl>
    {/if}
    {#each view.notes as note (note)}
      <p class="context-ring-note iris-muted">{note}</p>
    {/each}
    {#if onOpenUsage}
      <button
        type="button"
        class="iris-wash-hover iris-focus-ring mt-2 flex w-full items-center justify-between rounded-md px-2 py-1 text-scaled-[11px] font-medium iris-accent-ink"
        data-context-open-details
        onclick={() => {
          pinned = false;
          dismissed = true;
          onOpenUsage?.();
        }}
      >
        <span>Context &amp; Usage details</span>
        <span aria-hidden="true">→</span>
      </button>
    {/if}
   </div>
  </div>
{/if}

<style>
  .context-ring {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.5rem;
    height: 1.5rem;
    border-radius: 9999px;
    cursor: pointer;
    transition: background-color 120ms ease;
  }

  .context-ring:hover,
  .context-ring[aria-expanded='true'] {
    background: var(--glass-wash-active);
  }

  .context-ring:focus-visible {
    outline: 2px solid var(--glass-input-focus);
    outline-offset: -1px;
  }

  .context-ring svg {
    width: 1.0625rem;
    height: 1.0625rem;
  }

  /* The level colours the ring and the dot beside the number; the number is always given. */
  [data-level='ok'] {
    --context-ring-color: var(--ok);
  }

  [data-level='warn'] {
    --context-ring-color: var(--warn);
  }

  [data-level='danger'] {
    --context-ring-color: var(--err);
  }

  [data-level='unknown'] {
    --context-ring-color: var(--text-dim);
  }

  .context-ring {
    color: var(--context-ring-color);
  }

  /* A faint full circle, and over it the arc in the level's colour. */
  .context-ring-track {
    stroke: var(--text-dim);
    opacity: 0.38;
  }

  .context-ring-arc {
    transition: stroke-dasharray 240ms ease;
  }

  /* The panel itself must not clip: its bridge to the ring lies outside it. */
  .context-ring-panel {
    overflow: visible;
  }

  .context-ring-body {
    overflow-y: auto;
    padding: 0.625rem 0.75rem;
    line-height: 1.45;
  }

  /* Bridges the gap to the ring, so the pointer can reach the popover without leaving it. */
  .context-ring-panel::after {
    content: '';
    position: absolute;
    inset: 100% 0 auto;
    height: 0.5rem;
  }

  .context-ring-panel[data-side='below']::after {
    inset: auto 0 100%;
  }

  .context-ring-headline {
    display: flex;
    align-items: center;
    gap: 0.4375rem;
    margin-top: 0.0625rem;
    font-size: 0.875rem;
    font-weight: 600;
  }

  .context-ring-dot {
    flex-shrink: 0;
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 9999px;
    background: var(--context-ring-color);
  }

  [data-level='unknown'] .context-ring-dot {
    background: transparent;
    box-shadow: inset 0 0 0 1.5px var(--text-dim);
  }

  .context-ring-rows {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.125rem 0.75rem;
    margin-top: 0.4375rem;
  }

  .context-ring-rows dd {
    min-width: 0;
    overflow-wrap: anywhere;
    font-variant-numeric: tabular-nums;
  }

  .context-ring-note {
    margin-top: 0.4375rem;
    font-size: 0.6875rem;
  }

  @media (prefers-reduced-motion: reduce) {
    .context-ring,
    .context-ring-arc {
      transition: none;
    }
  }
</style>
