<script lang="ts">
  import { tick } from 'svelte';
  import {
    canScrollBy,
    nextFollowing,
    scrollEdges,
    wheelDeltaPx,
    WHEEL_GESTURE_MS,
    type ScrollEdges,
    type ScrollMetrics,
  } from '../activityScroll';

  /**
   * The full text of one reasoning step in a contained block: wrapped, capped in height
   * (the cap is in `app.css` and follows the chat text size) and scrolling by itself.
   *
   * - Live (the step is still arriving): the block follows its end, so new text scrolls
   *   up into view. Scrolling back inside it pauses following until the user returns to
   *   its end.
   * - Settled: the block starts at its first line and is never moved.
   *
   * The scroll rules are the activity window's own, from `activityScroll.ts`.
   */
  interface Props {
    text: string;
    live: boolean;
  }

  let { text, live }: Props = $props();

  let boxEl = $state<HTMLDivElement | null>(null);
  let textEl = $state<HTMLDivElement | null>(null);
  let following = $state(true);
  let edges = $state<ScrollEdges>({ scrollable: false, above: false, below: false });
  let lastScrollTop = 0;
  /** Time of the last wheel event that belongs to a gesture scrolling this block. */
  let lastWheelInside = Number.NEGATIVE_INFINITY;

  function metrics(el: HTMLElement): ScrollMetrics {
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  }

  function measure() {
    if (!boxEl) return;
    const next = scrollEdges(metrics(boxEl));
    if (next.scrollable !== edges.scrollable || next.above !== edges.above || next.below !== edges.below) {
      edges = next;
    }
    if (!next.scrollable) following = true;
  }

  function pinToEnd() {
    if (!boxEl) return;
    boxEl.scrollTop = boxEl.scrollHeight;
    lastScrollTop = boxEl.scrollTop;
    measure();
  }

  /**
   * Keep a live block at its end, unless the user has moved it up since the position was
   * last read. A scroll event arrives a frame after the scroll itself, and text can arrive
   * in between; putting the block back at its end then would undo the user's scroll.
   */
  function followEnd() {
    if (!boxEl) return;
    if (boxEl.scrollTop < lastScrollTop - 0.5) handleScroll();
    if (following) pinToEnd();
  }

  function handleScroll() {
    if (!boxEl) return;
    const m = metrics(boxEl);
    following = nextFollowing(following, m, lastScrollTop);
    lastScrollTop = m.scrollTop;
    measure();
  }

  // Follow the newest text of a live step; otherwise only re-read the position.
  $effect(() => {
    const _text = text;
    const follow = live && following;
    void tick().then(() => {
      if (follow) followEnd();
      else measure();
    });
  });

  // Height changes that are not new text: the text size, the chat width.
  $effect(() => {
    if (!boxEl || !textEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (live && following) followEnd();
      else measure();
    });
    observer.observe(boxEl);
    observer.observe(textEl);
    return () => observer.disconnect();
  });

  /**
   * The wheel scrolls the block while it can move in that direction, and the enclosing
   * activity window never takes that event. A gesture that began inside the block stays
   * attached to it by the webview, so once the block reaches its end the rest of that
   * gesture is passed by hand to the activity window, or to the transcript when the window
   * cannot move either. A new gesture at the block's end is left to the webview.
   */
  function handleWheel(e: WheelEvent) {
    if (!boxEl || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    if (canScrollBy(metrics(boxEl), e.deltaY)) {
      lastWheelInside = e.timeStamp;
      e.stopPropagation();
      return;
    }
    if (e.timeStamp - lastWheelInside > WHEEL_GESTURE_MS) return;
    const win = boxEl.closest<HTMLElement>('[data-activity-window]');
    const next =
      win && canScrollBy(metrics(win), e.deltaY)
        ? win
        : boxEl.closest<HTMLElement>('[data-transcript-scroll]');
    if (!next) return;
    lastWheelInside = e.timeStamp;
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    next.scrollTop += wheelDeltaPx(e.deltaY, e.deltaMode, next.clientHeight);
  }

  // Attached by hand: the handler may cancel the event, so it must not be passive. It
  // exists only while the block scrolls.
  $effect(() => {
    const el = boxEl;
    if (!el || !edges.scrollable) return;
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  });
</script>

<div class="iris-activity-reasoning-region">
  <!-- A scrolling block has to be reachable by keyboard; a short one is a plain group. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    bind:this={boxEl}
    class="iris-activity-reasoning-box iris-activity-reasoning"
    role="group"
    aria-label={live ? 'Reasoning, still arriving' : 'Reasoning'}
    tabindex={edges.scrollable ? 0 : undefined}
    data-reasoning-box
    data-live={live}
    data-scrollable={edges.scrollable}
    data-fade-top={edges.above}
    data-fade-bottom={edges.below}
    data-following={live ? following : undefined}
    data-zoom-scroll={live && following ? 'follow' : 'keep'}
    onscroll={handleScroll}
  >
    <div bind:this={textEl} class="iris-activity-reasoning-text">{text}</div>
  </div>
</div>
