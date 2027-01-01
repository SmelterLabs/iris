<script lang="ts">
  /**
   * Compact multi-line floating glass tooltip (`.iris-float`) for sidebar session-row
   * activity indicators (`>_` background tasks and running sub-agents).
   *
   * Portaled directly under `<body>` so it never clips at the sidebar's right edge or scroll
   * container, and rendered only while hovered or focused so idle rows add zero DOM nodes.
   */
  import { tick } from 'svelte';
  import { portal } from '../menuKeys';
  import {
    formatBackgroundTasksLabel,
    formatSubagentsLabel,
    placeSidebarTooltip,
    type SidebarSubagentSummary,
  } from '../sidebarActivity';

  interface Props {
    id: string;
    anchor: HTMLElement;
    kind: 'tasks' | 'subagents';
    taskCount?: number;
    subagentSummary?: SidebarSubagentSummary | null;
    onClose: () => void;
  }

  let {
    id,
    anchor,
    kind,
    taskCount = 0,
    subagentSummary = null,
    onClose,
  }: Props = $props();

  let tipEl = $state<HTMLDivElement | null>(null);
  let position = $state<{ x: number; y: number } | null>(null);

  const header = $derived(
    kind === 'tasks'
      ? formatBackgroundTasksLabel(taskCount)
      : formatSubagentsLabel(subagentSummary),
  );
  const models = $derived(kind === 'subagents' ? (subagentSummary?.models ?? []) : []);

  async function updatePosition() {
    await tick();
    if (!tipEl || !anchor.isConnected) return;
    const anchorRect = anchor.getBoundingClientRect();
    const tipRect = tipEl.getBoundingClientRect();
    position = placeSidebarTooltip(
      anchorRect,
      { width: tipRect.width, height: tipRect.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
  }

  $effect(() => {
    void anchor;
    void kind;
    void taskCount;
    void subagentSummary;
    void updatePosition();
  });

  $effect(() => {
    const close = () => onClose();
    // Only dismiss when the page itself or a scrollable ancestor containing the anchor scrolls;
    // unrelated panes (such as a streaming chat transcript) must not close the hovered tooltip.
    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        target === document ||
        target === window ||
        (target instanceof Node && target.contains(anchor))
      ) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', close, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  });
</script>

{#if header}
  <div
    {id}
    bind:this={tipEl}
    use:portal
    role="tooltip"
    class="iris-float iris-sidebar-tip"
    class:iris-sidebar-tip-ready={position !== null}
    style:left="{position?.x ?? 0}px"
    style:top="{position?.y ?? 0}px"
    data-sidebar-activity-tooltip={kind}
  >
    <div class="iris-sidebar-tip-header">{header}</div>
    {#if models.length > 0}
      <div class="iris-sidebar-tip-rows">
        {#each models as item (`${item.tintId}:${item.name}`)}
          <div class="iris-sidebar-tip-line" data-model-tint={item.tintId}>
            <span
              class="iris-sidebar-tip-dot"
              style="background: var(--model-tint-{item.tintId}-halo); box-shadow: 0 0 6px var(--model-tint-{item.tintId}-glow);"
              aria-hidden="true"
            ></span>
            <span>
              <span class="iris-sidebar-tip-count">{item.count} &times;</span>
              {item.name}
            </span>
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .iris-sidebar-tip {
    position: fixed;
    z-index: 320;
    pointer-events: none;
    max-width: min(20rem, calc(100vw - 20px));
    padding: 7px 10px;
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: var(--text);
    visibility: hidden;
    opacity: 0;
    transform: translateY(3px) scale(0.985);
    transition: opacity 120ms ease, transform 120ms ease;
  }

  .iris-sidebar-tip-ready {
    visibility: visible;
    opacity: 1;
    transform: translateY(0) scale(1);
  }

  .iris-sidebar-tip-header {
    font-size: calc(11.5px * var(--iris-text-scale, 1));
    font-weight: 500;
    line-height: 1.25;
    color: var(--ink);
    white-space: nowrap;
  }

  .iris-sidebar-tip-rows {
    display: flex;
    flex-direction: column;
    gap: 2.5px;
  }

  .iris-sidebar-tip-line {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: calc(11px * var(--iris-text-scale, 1));
    line-height: 1.3;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .iris-sidebar-tip-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex: none;
  }

  .iris-sidebar-tip-count {
    color: var(--ink);
    font-weight: 500;
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-sidebar-tip {
      transition: none;
      transform: none;
    }
  }
</style>
