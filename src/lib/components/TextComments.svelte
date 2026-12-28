<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    clearCommentMarks,
    indexText,
    markText,
    placeAfterBlock,
    placeAfterLine,
    selectedText,
  } from '../commentAnchors';
  import { locateText, type FileComment, type TextAnchor } from '../fileComments';
  import CommentCard from './CommentCard.svelte';

  /**
   * Comments on selected words of a rendered document or a source view.
   *
   * The text is HTML that Svelte does not own, so the comments are drawn here and then moved
   * under the words they are about, which are highlighted. Rendered as the first child of the
   * element that scrolls: comments whose words are gone stay at its top.
   */
  interface Props {
    /** The element that holds the text. A new one is passed when the text changes. */
    root: HTMLElement | null;
    /** Whether a comment goes under a block of the document or under a source line. */
    kind: 'document' | 'source';
    comments: readonly FileComment[];
    version: string;
    /** Opens the editor of a new comment and returns its id. */
    onStart: (anchor: TextAnchor) => string;
    /** Source views: the height the comments take under a line, for the line numbers. */
    onGaps?: (gaps: { line: number; height: number }[]) => void;
  }

  let { root, kind, comments, version, onStart, onGaps }: Props = $props();

  let host = $state<HTMLElement | null>(null);
  let missingEl = $state<HTMLElement | null>(null);
  let missing = $state.raw<ReadonlySet<string>>(new Set());
  let offer = $state.raw<{ anchor: TextAnchor; top: number; left: number } | null>(null);
  const cards = new Map<string, HTMLElement>();
  let lines = new Map<string, number>();
  let placedRoot: HTMLElement | null = null;
  let focusId: string | null = null;
  let sizes: ResizeObserver | null = null;

  function card(node: HTMLElement, id: string) {
    cards.set(id, node);
    sizes?.observe(node);
    return {
      destroy() {
        cards.delete(id);
        sizes?.unobserve(node);
        node.remove();
      },
    };
  }

  function reportGaps() {
    if (!onGaps || kind !== 'source') return;
    const heights = new Map<number, number>();
    for (const [id, line] of lines) {
      heights.set(line, (heights.get(line) ?? 0) + (cards.get(id)?.offsetHeight ?? 0));
    }
    onGaps([...heights].map(([line, height]) => ({ line, height })).sort((a, b) => a.line - b.line));
  }

  function layOut(text: HTMLElement, list: { id: string; anchor: TextAnchor }[]) {
    const focused = list.length > 0 ? document.activeElement : null;
    if (placedRoot?.isConnected) clearCommentMarks(placedRoot);
    placedRoot = null;
    if (list.length === 0) {
      if (lines.size > 0) {
        lines = new Map();
        reportGaps();
      }
      if (missing.size > 0) missing = new Set();
      focusId = null;
      return;
    }
    const indexed = indexText(text);
    const found: { id: string; start: number; end: number }[] = [];
    const lost = new Set<string>();
    for (const { id, anchor } of list) {
      const place = locateText(indexed.text, anchor);
      if (place) found.push({ id, ...place });
      else lost.add(id);
    }
    found.sort((a, b) => a.start - b.start || a.end - b.end);
    lines = new Map();
    let placedAny = false;
    for (const { id, start, end } of found) {
      const node = cards.get(id);
      const mark = markText(text, start, end, indexed);
      if (mark) placedAny = true;
      if (!node || !mark) continue;
      if (kind === 'source') lines.set(id, placeAfterLine(text, end, node, indexed));
      else placeAfterBlock(text, mark, node);
    }
    placedRoot = placedAny ? text : null;
    for (const id of lost) {
      const node = cards.get(id);
      if (node) missingEl?.append(node);
    }
    missing = lost;
    reportGaps();
    const started = focusId ? cards.get(focusId) : null;
    focusId = null;
    if (started) {
      started.querySelector('textarea')?.focus({ preventScroll: true });
      started.scrollIntoView({ block: 'nearest' });
    } else if (focused instanceof HTMLElement && focused.closest('[data-comment-card]')) {
      // Moving an element in the page takes the focus out of it.
      focused.focus({ preventScroll: true });
    }
  }

  let round = 0;
  $effect(() => {
    const text = root;
    const list = comments.flatMap(({ id, anchor }) => (anchor.kind === 'text' ? [{ id, anchor }] : []));
    const current = ++round;
    if (!text) return;
    void tick().then(() => {
      if (current === round && text.isConnected) layOut(text, list);
    });
  });

  // --- The button beside a selection -------------------------------------------------------
  let pressed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function offerComment() {
    const scroller = host?.parentElement;
    const selection = window.getSelection();
    const anchor = root && !pressed ? selectedText(root, selection) : null;
    if (!anchor || !scroller || !selection) {
      offer = null;
      return;
    }
    const rects = selection.getRangeAt(0).getClientRects?.() ?? [];
    const rect = rects[rects.length - 1];
    const box = scroller.getBoundingClientRect();
    // Under the end of the selection, inside what is visible of the pane.
    const top = Math.min(Math.max((rect?.bottom ?? box.top) - box.top + 6, 8), scroller.clientHeight - 44);
    const left = Math.min(Math.max((rect?.right ?? box.left) - box.left - 50, 8), scroller.clientWidth - 124);
    offer = {
      anchor,
      top: Math.max(8, top) + scroller.scrollTop,
      left: Math.max(8, left) + scroller.scrollLeft,
    };
  }

  function offerSoon() {
    clearTimeout(timer);
    timer = setTimeout(offerComment, 120);
  }

  function start() {
    if (!offer) return;
    focusId = onStart(offer.anchor);
    offer = null;
    window.getSelection()?.removeAllRanges();
  }

  onMount(() => {
    if (typeof ResizeObserver !== 'undefined') {
      sizes = new ResizeObserver(reportGaps);
      for (const node of cards.values()) sizes.observe(node);
    }
    return () => {
      clearTimeout(timer);
      sizes?.disconnect();
      if (placedRoot?.isConnected) clearCommentMarks(placedRoot);
      placedRoot = null;
    };
  });
</script>

<svelte:document onselectionchange={offerSoon} />
<svelte:window
  onpointerdown={(e) => {
    pressed = e.pointerType === 'mouse';
  }}
  onpointerup={() => {
    pressed = false;
    offerSoon();
  }}
  onpointercancel={() => (pressed = false)}
/>

<div bind:this={host} class="contents">
  <div hidden>
    {#each comments as comment (comment.id)}
      <div>
        <div class="iris-comment-card" data-comment-card use:card={comment.id}>
          <CommentCard {comment} {version} missing={missing.has(comment.id)} />
        </div>
      </div>
    {/each}
  </div>
  <div bind:this={missingEl} data-comments-missing></div>
  {#if offer}
    <button
      type="button"
      class="iris-comment-add"
      style:top="{offer.top}px"
      style:left="{offer.left}px"
      data-comment-add
      onpointerdown={(e) => e.preventDefault()}
      onclick={start}
    >
      Add comment
    </button>
  {/if}
</div>
