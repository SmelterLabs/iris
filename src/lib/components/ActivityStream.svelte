<script lang="ts">
  import { tick } from 'svelte';
  import {
    canScrollBy,
    hiddenErrorsLabel,
    hiddenLines,
    isAtActivityEnd,
    nextFollowing,
    scrollEdges,
    wheelDeltaPx,
    WHEEL_GESTURE_MS,
    type LineBox,
    type ScrollEdges,
    type ScrollMetrics,
  } from '../activityScroll';
  import {
    ACTIVITY_LIVE_RENDER_LIMIT,
    ACTIVITY_RENDER_STEP,
    ACTIVITY_WINDOW_ROWS,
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
   * - Open (running, or finished and listed): the lines grow up to `ACTIVITY_WINDOW_ROWS`
   *   rows; from there the list is a window with its own scroll, so more lines no longer
   *   move the transcript. The cap is the same for running, finished and reopened streams.
   * - Running: the window follows its newest line, with a live status line underneath.
   *   Scrolling back inside the window pauses following until the user returns to its end.
   * - Finished: one summary line. Clicking it lists the lines again. Failed lines stay
   *   visible while folded.
   *
   * The scroll rules themselves are in `activityScroll.ts`.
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
    /** Show or hide the details of a line; without `open` the current choice is flipped. */
    onToggleItem: (id: string, open?: boolean) => void;
    /** Opens a file referenced by an expanded tool step in the Artifacts viewer. */
    onOpenFile?: ((path: string) => void) | null;
    /** Opens the Changes tab on this chat's changes (revealing `path`). */
    onSeeInChanges?: ((path: string) => void) | null;
    /** True when `path` is listed in this chat's changes. */
    isFileInChanges?: ((path: string) => boolean) | null;
  }

  let {
    block,
    mode,
    choice,
    expandedItems,
    live,
    onToggle,
    onToggleItem,
    onOpenFile = null,
    onSeeInChanges = null,
    isFileInChanges = null,
  }: Props = $props();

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
  const lastItem = $derived(block.items[block.items.length - 1] ?? null);
  const lastItemId = $derived(lastItem?.id ?? null);
  /**
   * The reasoning step that is still arriving: the newest line of the turn's last block.
   * Its text is shown in full without a click, and it goes back to one line as soon as
   * anything follows it (a tool call, the reply, the end of the turn).
   */
  const liveReasoningId = $derived(
    running && live !== null && lastItem?.kind === 'reasoning' ? lastItem.id : null,
  );

  /** The user's choice for a line wins; otherwise only the live reasoning step is open. */
  function isItemExpanded(id: string): boolean {
    return expandedItems[id] ?? id === liveReasoningId;
  }

  let rootEl = $state<HTMLDivElement | null>(null);
  let windowEl = $state<HTMLDivElement | null>(null);
  let linesEl = $state<HTMLDivElement | null>(null);
  /** The window keeps its newest line in view until the user scrolls back inside it. */
  let following = $state(true);
  let edges = $state<ScrollEdges>({ scrollable: false, above: false, below: false });
  /** Failed lines scrolled out of view, per side. */
  let errorsAbove = $state(0);
  let errorsBelow = $state(0);
  let lastScrollTop = 0;
  /** Time of the last wheel event that belongs to a gesture scrolling this window. */
  let lastWheelInside = Number.NEGATIVE_INFINITY;

  const windowLabel = $derived(
    `Agent activity, ${block.items.length} ${block.items.length === 1 ? 'line' : 'lines'}`,
  );

  function metrics(el: HTMLElement): ScrollMetrics {
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  }

  /** The one-line part of every failed line (not its expanded details). */
  function errorLineEls(): HTMLElement[] {
    if (!linesEl) return [];
    return Array.from(
      linesEl.querySelectorAll<HTMLElement>(':scope > [data-error="true"] > .iris-activity-line'),
    );
  }

  function lineBoxes(els: HTMLElement[]): LineBox[] {
    if (!windowEl) return [];
    const top = windowEl.getBoundingClientRect().top;
    return els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top - top, height: rect.height };
    });
  }

  /** Read where the window stands: whether it scrolls, the fades, hidden failed lines. */
  function measure() {
    if (!windowEl) return;
    const m = metrics(windowEl);
    const next = scrollEdges(m);
    if (next.scrollable !== edges.scrollable || next.above !== edges.above || next.below !== edges.below) {
      edges = next;
    }
    if (!next.scrollable) {
      following = true;
      errorsAbove = 0;
      errorsBelow = 0;
      return;
    }
    const hidden = hiddenLines(lineBoxes(errorLineEls()), m.clientHeight);
    errorsAbove = hidden.above.length;
    errorsBelow = hidden.below.length;
  }

  function pinToEnd() {
    if (!windowEl) return;
    windowEl.scrollTop = windowEl.scrollHeight;
    lastScrollTop = windowEl.scrollTop;
    measure();
  }

  /**
   * Keep a running window at its end, unless the user has moved it up since the position
   * was last read. A scroll event arrives a frame after the scroll itself, and a line or a
   * piece of reasoning can arrive in between; putting the window back at its end then
   * would undo the user's scroll.
   */
  function followEnd() {
    if (!windowEl) return;
    if (windowEl.scrollTop < lastScrollTop - 0.5) handleWindowScroll();
    if (following) pinToEnd();
    else measure();
  }

  function handleWindowScroll() {
    if (!windowEl) return;
    const m = metrics(windowEl);
    following = nextFollowing(following, m, lastScrollTop);
    lastScrollTop = m.scrollTop;
    measure();
  }

  // Follow the newest line of a running stream; otherwise only re-read the position.
  $effect(() => {
    const _count = block.items.length;
    const _last = lastItemId;
    const _shown = shownItems.length;
    const follow = running && open && following;
    void tick().then(() => {
      if (follow) followEnd();
      else measure();
    });
  });

  // Height changes that are not new lines: expanded details, the text size, the chat width.
  $effect(() => {
    if (!windowEl || !linesEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (running && following) followEnd();
      else measure();
    });
    observer.observe(windowEl);
    observer.observe(linesEl);
    return () => observer.disconnect();
  });

  /**
   * The wheel scrolls the window while it can move in that direction. At either end a new
   * wheel gesture scrolls the transcript by itself (the webview hands it on). A gesture
   * that began inside the window stays attached to it, so its remaining events are passed
   * to the transcript here; otherwise the pointer would sit on a list that no longer moves.
   */
  function handleWindowWheel(e: WheelEvent) {
    if (!windowEl || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (canScrollBy(metrics(windowEl), e.deltaY)) {
      lastWheelInside = e.timeStamp;
      return;
    }
    if (e.timeStamp - lastWheelInside > WHEEL_GESTURE_MS) return;
    const scroller = windowEl.closest<HTMLElement>('[data-transcript-scroll]');
    if (!scroller) return;
    lastWheelInside = e.timeStamp;
    if (e.cancelable) e.preventDefault();
    scroller.scrollTop += wheelDeltaPx(e.deltaY, e.deltaMode, scroller.clientHeight);
  }

  // Attached by hand: the handler may cancel the event, so it must not be passive. It
  // exists only while the window scrolls.
  $effect(() => {
    const el = windowEl;
    if (!el || !edges.scrollable) return;
    el.addEventListener('wheel', handleWindowWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWindowWheel);
  });

  /** Bring the nearest failed line on that side into the middle of the window. */
  function jumpToError(side: 'above' | 'below') {
    if (!windowEl) return;
    const els = errorLineEls();
    const boxes = lineBoxes(els);
    const hidden = hiddenLines(boxes, windowEl.clientHeight);
    const index = side === 'above' ? hidden.above[hidden.above.length - 1] : hidden.below[0];
    if (index === undefined) return;
    const box = boxes[index];
    windowEl.scrollTop += box.top - (windowEl.clientHeight - box.height) / 2;
    lastScrollTop = windowEl.scrollTop;
    if (!isAtActivityEnd(metrics(windowEl))) following = false;
    measure();
    if (els[index] instanceof HTMLButtonElement) els[index].focus({ preventScroll: true });
  }

  /** Opening the details of a line is reading: a running stream stops following. */
  function toggleItem(id: string) {
    const openNow = isItemExpanded(id);
    if (running && !openNow) following = false;
    onToggleItem(id, !openNow);
  }

  // When the lines are folded or listed without the user asking (the turn ended), or the
  // live reasoning step goes back to one line, text the user is reading further down must
  // not move. If this block ends above the visible
  // part of the transcript, the transcript scroll position is corrected by the change in
  // height. (A click on the summary line needs no correction: the line stays put.)
  let bottomBefore: number | null = null;
  $effect.pre(() => {
    const _open = open;
    const _running = running;
    const _reasoning = liveReasoningId;
    bottomBefore = rootEl ? rootEl.getBoundingClientRect().bottom : null;
  });
  $effect(() => {
    const _open = open;
    const _running = running;
    const _reasoning = liveReasoningId;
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
    <div class="iris-activity-region">
      <!-- A scroll window has to be reachable by keyboard; below the cap it is a plain group. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        bind:this={windowEl}
        class="iris-activity-window"
        role="group"
        aria-label={windowLabel}
        tabindex={edges.scrollable ? 0 : undefined}
        style="--iris-activity-rows: {ACTIVITY_WINDOW_ROWS};"
        data-activity-window
        data-scrollable={edges.scrollable}
        data-fade-top={edges.above}
        data-fade-bottom={edges.below}
        data-following={running ? following : undefined}
        data-zoom-scroll={running && following ? 'follow' : 'keep'}
        onscroll={handleWindowScroll}
      >
        <div bind:this={linesEl} class="iris-activity-lines" data-zoom-anchors>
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
              expanded={isItemExpanded(item.id)}
              active={item.id === liveReasoningId}
              onToggle={() => toggleItem(item.id)}
              {onOpenFile}
              {onSeeInChanges}
              {isFileInChanges}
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
      </div>
      {#if errorsAbove > 0}
        <button
          type="button"
          class="iris-activity-jump"
          data-activity-jump="above"
          title="Scroll to the failed line"
          onclick={() => jumpToError('above')}
        >
          <span aria-hidden="true">↑</span> {hiddenErrorsLabel(errorsAbove, 'above')}
        </button>
      {/if}
      {#if errorsBelow > 0}
        <button
          type="button"
          class="iris-activity-jump"
          data-activity-jump="below"
          title="Scroll to the failed line"
          onclick={() => jumpToError('below')}
        >
          <span aria-hidden="true">↓</span> {hiddenErrorsLabel(errorsBelow, 'below')}
        </button>
      {/if}
    </div>
  {/if}

  {#each foldedItems as item (item.id)}
    <ActivityLine
      {item}
      expanded={Boolean(expandedItems[item.id])}
      onToggle={() => onToggleItem(item.id)}
      {onOpenFile}
      {onSeeInChanges}
      {isFileInChanges}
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
