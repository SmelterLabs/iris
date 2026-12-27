<script lang="ts">
  import { onDestroy, tick } from 'svelte';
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
   * Long text is split into append-only line-aligned blocks so streaming only re-lays out
   * the active tail block, and scroll/edge sync is coalesced to at most once per animation
   * frame. The scroll rules are the activity window's own, from `activityScroll.ts`.
   */
  interface Props {
    text: string;
    live: boolean;
  }

  interface ReasoningChunk {
    id: number;
    text: string;
  }

  /** Target size of each sealed paragraph block (split strictly after a newline). */
  const CHUNK_TARGET_CHARS = 2048;
  /** Hard split cap when a single line has no newline, avoiding O(N^2) single-block layout. */
  const CHUNK_HARD_MAX_CHARS = 4096;
  const APPEND_CHECK_CHARS = 64;

  let { text, live }: Props = $props();

  let boxEl = $state<HTMLDivElement | null>(null);
  let following = $state(true);
  let edges = $state<ScrollEdges>({ scrollable: false, above: false, below: false });
  let lastScrollTop = 0;
  /** Time of the last wheel event that belongs to a gesture scrolling this block. */
  let lastWheelInside = Number.NEGATIVE_INFINITY;
  let rafId: number | null = null;

  function matchesAt(source: string, offset: number, expected: string): boolean {
    for (let i = 0; i < expected.length; i++) {
      if (source.charCodeAt(offset + i) !== expected.charCodeAt(i)) return false;
    }
    return true;
  }

  function findSplitEnd(source: string, start: number): number {
    const remaining = source.length - start;
    if (remaining <= CHUNK_TARGET_CHARS) return -1;
    const nl = source.indexOf('\n', start + CHUNK_TARGET_CHARS);
    if (nl !== -1 && nl - start < CHUNK_HARD_MAX_CHARS) return nl + 1;
    if (remaining <= CHUNK_HARD_MAX_CHARS) return -1;
    const cap = start + CHUNK_HARD_MAX_CHARS;
    const sp = source.lastIndexOf(' ', cap);
    const split = sp > start + CHUNK_TARGET_CHARS ? sp + 1 : cap;
    const prev = source.charCodeAt(split - 1);
    return prev >= 0xd800 && prev <= 0xdbff && split < source.length ? split + 1 : split;
  }

  // Plain cache so incremental live appends reuse immutable sealed chunks in O(1) without
  // flattening the growing string or re-laying out earlier paragraphs.
  let chunkCache = {
    text: '',
    sealed: [] as ReasoningChunk[],
    sealedLen: 0,
    sealedHead: '',
    lastSealedTail: '',
    tail: '',
    nextId: 0,
  };

  const blocks = $derived.by(() => {
    const next = text;
    if (next === chunkCache.text) {
      return { sealed: chunkCache.sealed, tail: chunkCache.tail };
    }

    let sealed = chunkCache.sealed;
    let sealedLen = chunkCache.sealedLen;
    let nextId = chunkCache.nextId;

    const canAppend =
      live &&
      sealedLen > 0 &&
      next.length >= chunkCache.text.length &&
      matchesAt(next, 0, chunkCache.sealedHead) &&
      matchesAt(next, sealedLen - chunkCache.lastSealedTail.length, chunkCache.lastSealedTail) &&
      matchesAt(next, sealedLen, chunkCache.tail);

    if (!canAppend) {
      sealed = [];
      sealedLen = 0;
    }

    let cloned = !canAppend;
    let splitEnd = findSplitEnd(next, sealedLen);
    while (splitEnd !== -1) {
      if (!cloned) {
        sealed = sealed.slice();
        cloned = true;
      }
      sealed.push({ id: nextId++, text: next.slice(sealedLen, splitEnd) });
      sealedLen = splitEnd;
      splitEnd = findSplitEnd(next, sealedLen);
    }

    const tail = sealedLen === 0 ? next : next.slice(sealedLen);
    const last = sealed.length > 0 ? sealed[sealed.length - 1].text : '';
    chunkCache = {
      text: next,
      sealed,
      sealedLen,
      sealedHead: sealed.length > 0 ? sealed[0].text.slice(0, APPEND_CHECK_CHARS) : '',
      lastSealedTail: last.slice(-APPEND_CHECK_CHARS),
      tail,
      nextId,
    };
    return { sealed, tail };
  });

  // Separate deriveds so Svelte skips `{#each}` reconciliation when only the tail grows.
  const sealedChunks = $derived(blocks.sealed);
  const tailText = $derived(blocks.tail);

  function metrics(el: HTMLElement): ScrollMetrics {
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  }

  function updateEdges(m: ScrollMetrics) {
    const next = scrollEdges(m);
    if (next.scrollable !== edges.scrollable || next.above !== edges.above || next.below !== edges.below) {
      edges = next;
    }
    if (!next.scrollable) following = true;
  }

  function measure() {
    if (!boxEl) return;
    updateEdges(metrics(boxEl));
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
    updateEdges(m);
  }

  function syncScroll() {
    rafId = null;
    if (!boxEl) return;
    if (live && following) followEnd();
    else measure();
  }

  function scheduleSync() {
    if (typeof requestAnimationFrame === 'undefined') {
      void tick().then(syncScroll);
      return;
    }
    if (rafId !== null) return;
    rafId = requestAnimationFrame(syncScroll);
  }

  function cancelSync() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  onDestroy(cancelSync);

  // Follow the newest text of a live step; otherwise only re-read the position.
  $effect(() => {
    const _text = text;
    const _live = live;
    const _following = following;
    scheduleSync();
  });

  // Box size changes that are not new text: the text size, the chat width.
  // Observing only `boxEl` avoids firing on every streaming delta once capped at max-height.
  $effect(() => {
    if (!boxEl || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      scheduleSync();
    });
    observer.observe(boxEl);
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
    <div class="iris-activity-reasoning-text">{#each sealedChunks as chunk (chunk.id)}<span
      class="iris-activity-reasoning-chunk"
      data-reasoning-chunk
    >{chunk.text}</span>{/each}{#if tailText}<span
      class="iris-activity-reasoning-chunk"
      data-reasoning-chunk
    >{tailText}</span>{/if}</div>
  </div>
</div>

<style>
  .iris-activity-reasoning-chunk {
    display: block;
    contain: layout style paint;
  }
</style>
