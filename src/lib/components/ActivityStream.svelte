<script lang="ts">
  import { tick } from 'svelte';
  import {
    ACTIVITY_LIVE_RENDER_LIMIT,
    ACTIVITY_RENDER_STEP,
    ACTIVITY_WINDOW_HEIGHT_PX,
    activitySummary,
    foldedVisibleItems,
    isActivityOpen,
    type ActivityBlock,
    type ActivityDetailMode,
    type LiveStatus,
  } from '../transcript';
  import ActivityLine from './ActivityLine.svelte';
  import LiveStatusLine from './LiveStatusLine.svelte';

  /**
   * The activity of one stretch of a turn: tool calls, reasoning and status updates as
   * quiet gray lines, without a bubble.
   *
   * - Running: lines are appended as they happen, up to `ACTIVITY_WINDOW_HEIGHT_PX`; from
   *   there it is a rolling window that follows the newest line, with a live status line
   *   underneath. Scrolling back inside the window pauses following until the user returns
   *   to its end.
   * - Finished: one summary line. Clicking it lists the lines again. Failed lines stay
   *   visible while folded.
   */
  interface Props {
    block: ActivityBlock;
    mode: ActivityDetailMode;
    /** The user's own open or closed choice for this block, if they made one. */
    choice: boolean | undefined;
    /** Ids of lines whose details are shown. */
    expandedItems: Record<string, boolean>;
    /** Status line of the running turn; only the turn's last block has one. */
    live: { status: LiveStatus; startedAtMs: number } | null;
    onToggle: (open: boolean) => void;
    onToggleItem: (id: string) => void;
  }

  let { block, mode, choice, expandedItems, live, onToggle, onToggleItem }: Props = $props();

  const running = $derived(block.state === 'running');
  const open = $derived(isActivityOpen(block, mode, choice));
  const summary = $derived(activitySummary(block));
  const foldedItems = $derived(open ? [] : foldedVisibleItems(block));

  // Only part of a long list is in the DOM: the newest lines while running, the first
  // lines once finished. The rest is added on request.
  let extraLines = $state(0);
  const renderLimit = $derived(ACTIVITY_LIVE_RENDER_LIMIT + extraLines);
  const hiddenCount = $derived(Math.max(0, block.items.length - renderLimit));
  const shownItems = $derived(
    !open
      ? []
      : hiddenCount === 0
        ? block.items
        : running
          ? block.items.slice(-renderLimit)
          : block.items.slice(0, renderLimit),
  );
  const lastItemId = $derived(block.items[block.items.length - 1]?.id ?? null);

  let rootEl = $state<HTMLDivElement | null>(null);
  let windowEl = $state<HTMLDivElement | null>(null);
  /** The window keeps its newest line in view until the user scrolls back inside it. */
  let following = $state(true);
  let faded = $state(false);

  function handleWindowScroll() {
    if (!windowEl) return;
    const gap = windowEl.scrollHeight - windowEl.scrollTop - windowEl.clientHeight;
    following = gap < 16;
    faded = windowEl.scrollTop > 2;
  }

  // Follow the newest line of a running stream.
  $effect(() => {
    const _count = block.items.length;
    const _last = lastItemId;
    if (!running || !open || !following) return;
    void tick().then(() => {
      if (!windowEl) return;
      windowEl.scrollTop = windowEl.scrollHeight;
      faded = windowEl.scrollTop > 2;
    });
  });

  // When the lines are folded or listed without the user asking (the turn ended), text
  // the user is reading further down must not move. If this block ends above the visible
  // part of the transcript, the transcript scroll position is corrected by the change in
  // height. (A click on the summary line needs no correction: the line stays put.)
  let bottomBefore: number | null = null;
  $effect.pre(() => {
    const _open = open;
    const _running = running;
    bottomBefore = rootEl ? rootEl.getBoundingClientRect().bottom : null;
  });
  $effect(() => {
    const _open = open;
    const _running = running;
    if (!rootEl || bottomBefore === null) return;
    const scroller = rootEl.closest<HTMLElement>('[data-transcript-scroll]');
    if (!scroller) return;
    const delta = rootEl.getBoundingClientRect().bottom - bottomBefore;
    if (delta !== 0 && bottomBefore <= scroller.getBoundingClientRect().top + 1) {
      scroller.scrollTop += delta;
    }
    bottomBefore = null;
  });

  function toggle() {
    onToggle(!open);
  }
</script>

{#if !running || live || open || foldedItems.length > 0}
<div
  bind:this={rootEl}
  class="iris-activity"
  data-activity-block={block.id}
  data-state={block.state}
  data-open={open}
  data-live={running}
>
  {#if !running}
    <button
      type="button"
      class="iris-activity-line iris-activity-button iris-activity-fold"
      data-activity-summary
      aria-expanded={open}
      onclick={toggle}
    >
      <span class="iris-activity-glyph iris-activity-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      <span class="iris-activity-summary {block.state === 'failed' ? 'iris-activity-error-text' : ''}">
        {summary}
      </span>
    </button>
  {/if}

  {#if open && block.items.length > 0}
    <div
      bind:this={windowEl}
      class={running ? 'iris-activity-window' : 'iris-activity-list'}
      style={running ? `max-height: ${ACTIVITY_WINDOW_HEIGHT_PX}px;` : undefined}
      data-faded={running && faded}
      onscroll={running ? handleWindowScroll : undefined}
    >
      {#if hiddenCount > 0 && running}
        <button
          type="button"
          class="iris-activity-line iris-activity-button iris-activity-more"
          onclick={() => (extraLines += ACTIVITY_RENDER_STEP)}
        >
          Show {Math.min(hiddenCount, ACTIVITY_RENDER_STEP)} earlier lines ({hiddenCount} not shown)
        </button>
      {/if}
      {#each shownItems as item (item.id)}
        <ActivityLine
          {item}
          expanded={Boolean(expandedItems[item.id])}
          active={running && item.id === lastItemId}
          onToggle={() => onToggleItem(item.id)}
        />
      {/each}
      {#if hiddenCount > 0 && !running}
        <button
          type="button"
          class="iris-activity-line iris-activity-button iris-activity-more"
          onclick={() => (extraLines += ACTIVITY_RENDER_STEP)}
        >
          Show {Math.min(hiddenCount, ACTIVITY_RENDER_STEP)} more lines ({hiddenCount} not shown)
        </button>
      {/if}
    </div>
  {/if}

  {#each foldedItems as item (item.id)}
    <ActivityLine
      {item}
      expanded={Boolean(expandedItems[item.id])}
      onToggle={() => onToggleItem(item.id)}
    />
  {/each}

  {#if running && live}
    <LiveStatusLine
      status={live.status}
      startedAtMs={live.startedAtMs}
      open={block.items.length > 0 ? open : null}
      onToggle={toggle}
    />
  {/if}
</div>
{/if}
