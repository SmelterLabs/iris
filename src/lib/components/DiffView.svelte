<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { locateLine, rowAnchor, type DiffRow, type ParsedDiff } from '../diffLines';
  import {
    DIFF_DEFAULT_GAP_HEIGHT,
    DIFF_DEFAULT_ROW_HEIGHT,
    DIFF_DEFAULT_VIEWPORT_HEIGHT,
    DIFF_LINE_DISPLAY_LIMIT,
    DIFF_VIRTUAL_THRESHOLD,
    buildDiffLayout,
    computeDiffWindow,
    formatDiffLineDisplay,
    scrollTopForDiffRow,
    shouldUpdateDiffScroll,
  } from '../diffWindow';
  import type { FileComment, LineAnchor } from '../fileComments';
  import CommentCard from './CommentCard.svelte';

  /** A change of one file with the file's line numbers. A click on a line comments on it. */
  interface Props {
    diff: ParsedDiff;
    comments: readonly FileComment[];
    version: string;
    /** Opens the editor of a new comment and returns its id. Absent: lines are only shown. */
    onStart?: ((anchor: LineAnchor) => string) | null;
  }

  let { diff, comments, version, onStart = null }: Props = $props();

  const SIGNS: Partial<Record<DiffRow['kind'], string>> = { added: '+', removed: '−' };

  let scroller = $state<HTMLElement | null>(null);
  let body = $state<HTMLElement | null>(null);
  let missingHost = $state<HTMLElement | null>(null);
  /** The one line number that the Tab key reaches; the arrow keys move it. */
  let current = $state(0);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let rowHeight = $state(DIFF_DEFAULT_ROW_HEIGHT);
  let gapHeight = $state(DIFF_DEFAULT_GAP_HEIGHT);
  let listOffsetTop = $state(0);
  let expandedLines = $state.raw<ReadonlySet<number>>(new Set());
  let commentHeightVersion = $state(0);
  const measuredCommentHeights = new Map<number, number>();

  let prevDiff: ParsedDiff | null = null;
  $effect(() => {
    if (diff === prevDiff) return;
    prevDiff = diff;
    untrack(() => {
      if (expandedLines.size > 0) expandedLines = new Set();
      if (measuredCommentHeights.size > 0) {
        measuredCommentHeights.clear();
        commentHeightVersion += 1;
      }
    });
  });

  const virtualized = $derived(diff.rows.length > DIFF_VIRTUAL_THRESHOLD);

  const placed = $derived.by(() => {
    const byRow = new Map<number, FileComment[]>();
    const counts = new Map<number, number>();
    const missing: FileComment[] = [];
    for (const comment of comments) {
      const row = comment.anchor.kind === 'line' ? locateLine(diff.rows, comment.anchor) : -1;
      if (row < 0) {
        missing.push(comment);
      } else {
        const list = byRow.get(row);
        if (list) {
          list.push(comment);
          counts.set(row, list.length);
        } else {
          byRow.set(row, [comment]);
          counts.set(row, 1);
        }
      }
    }
    return { byRow, counts, missing };
  });

  const layout = $derived.by(() => {
    if (!virtualized) return null;
    void commentHeightVersion;
    return buildDiffLayout(diff.rows, placed.counts, measuredCommentHeights, {
      row: rowHeight,
      gap: gapHeight,
    });
  });

  const windowSlice = $derived.by(() => {
    if (!layout) {
      return { start: 0, end: diff.rows.length, topPad: 0, bottomPad: 0, totalHeight: 0, virtualized: false };
    }
    return computeDiffWindow(layout, {
      scrollTop,
      viewportHeight,
      listOffsetTop,
    });
  });

  const visibleRows = $derived(
    virtualized ? diff.rows.slice(windowSlice.start, windowSlice.end) : diff.rows,
  );

  const digits = $derived.by(() => {
    let max = 0;
    for (let i = 0; i < diff.rows.length; i += 1) {
      const row = diff.rows[i];
      if (row.oldLine !== null && row.oldLine > max) max = row.oldLine;
      if (row.newLine !== null && row.newLine > max) max = row.newLine;
    }
    return String(max).length;
  });

  const tabRow = $derived.by(() => {
    const { start, end } = windowSlice;
    if (current >= start && current < end && diff.rows[current] && rowAnchor(diff.rows[current])) {
      return current;
    }
    for (let i = start; i < end; i += 1) {
      if (rowAnchor(diff.rows[i])) return i;
    }
    return -1;
  });

  function measureGeometry() {
    if (!scroller || !body) return;
    const nextViewport = scroller.clientHeight;
    if (nextViewport > 0 && Math.abs(nextViewport - viewportHeight) >= 1) {
      viewportHeight = nextViewport;
    }
    const nextOffset = missingHost ? missingHost.offsetHeight : 0;
    if (Math.abs(nextOffset - listOffsetTop) >= 1) {
      listOffsetTop = nextOffset;
    }
    let sampleRow: HTMLElement | null = null;
    for (const row of body.querySelectorAll<HTMLElement>('.iris-diff-row')) {
      if (!row.querySelector('[data-diff-expand-line]')) {
        sampleRow = row;
        break;
      }
      sampleRow ??= row;
    }
    if (sampleRow) {
      const h = sampleRow.getBoundingClientRect().height;
      if (h > 0 && Math.abs(h - rowHeight) >= 0.5) rowHeight = h;
    }
    const sampleGap = body.querySelector<HTMLElement>('.iris-diff-gap');
    if (sampleGap) {
      const h = sampleGap.getBoundingClientRect().height;
      if (h > 0 && Math.abs(h - gapHeight) >= 0.5) gapHeight = h;
    }
    if (placed.byRow.size > 0) {
      const totals = new Map<number, number>();
      for (const card of body.querySelectorAll<HTMLElement>('[data-diff-comment-row]')) {
        const idx = Number(card.dataset.diffCommentRow);
        const h = card.offsetHeight;
        if (h > 0) totals.set(idx, (totals.get(idx) ?? 0) + h);
      }
      let changed = false;
      for (const [idx, h] of totals) {
        const prev = measuredCommentHeights.get(idx);
        if (prev === undefined || Math.abs(prev - h) >= 1) {
          measuredCommentHeights.set(idx, h);
          changed = true;
        }
      }
      if (changed) commentHeightVersion += 1;
    }
  }

  $effect(() => {
    if (!virtualized || !scroller) return;
    const el = scroller;
    untrack(measureGeometry);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureGeometry());
    observer.observe(el);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (!virtualized || !body) return;
    void placed.missing.length;
    void placed.byRow.size;
    void windowSlice.start;
    void windowSlice.end;
    for (const c of comments) void c.draft;
    if (placed.byRow.size === 0 && measuredCommentHeights.size > 0) {
      untrack(() => {
        measuredCommentHeights.clear();
        commentHeightVersion += 1;
      });
    }
    if (placed.missing.length === 0 && placed.byRow.size === 0 && listOffsetTop === 0) return;
    untrack(measureGeometry);
  });

  function handleScroll() {
    if (!scroller) return;
    const next = scroller.scrollTop;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    if (!shouldUpdateDiffScroll(scrollTop, next, rowHeight, maxScroll)) return;
    scrollTop = next;
  }

  function revealRow(index: number, align: 'nearest' | 'center' = 'nearest'): boolean {
    if (!virtualized || !layout || !scroller) return false;
    const vh = viewportHeight > 0 ? viewportHeight : scroller.clientHeight || DIFF_DEFAULT_VIEWPORT_HEIGHT;
    const targetTop = scrollTopForDiffRow(layout, index, {
      listOffsetTop,
      scrollTop: scroller.scrollTop,
      viewportHeight: vh,
      align,
    });
    if (targetTop !== null) {
      scroller.scrollTop = targetTop;
      scrollTop = targetTop;
      return true;
    }
    if (index < windowSlice.start || index >= windowSlice.end) {
      const fallbackTop = Math.max(0, Math.round(listOffsetTop + layout.offsets[index]));
      scroller.scrollTop = fallbackTop;
      scrollTop = fallbackTop;
      return true;
    }
    return false;
  }

  /** Scroll to a specific row index so it (and any attached comment) is mounted and visible. */
  export async function scrollToRow(index: number, align: 'nearest' | 'center' = 'center'): Promise<void> {
    if (index < 0 || index >= diff.rows.length) return;
    if (virtualized && revealRow(index, align)) await tick();
    body?.querySelector<HTMLElement>(`[data-diff-row="${index}"]`)?.scrollIntoView({ block: align });
  }

  function lineLabel(row: DiffRow): string {
    return row.newLine === null ? `removed line ${row.oldLine}` : `line ${row.newLine}`;
  }

  function toggleLine(index: number, e: MouseEvent) {
    e.stopPropagation();
    const next = new Set(expandedLines);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    expandedLines = next;
  }

  async function startAt(index: number) {
    const row = diff.rows[index];
    const anchor = row && rowAnchor(row);
    if (!anchor || !onStart) return;
    current = index;
    if (virtualized) revealRow(index, 'nearest');
    const id = onStart(anchor);
    await tick();
    const card = body?.querySelector<HTMLElement>(`[data-comment="${id}"]`);
    card?.querySelector('textarea')?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: 'nearest' });
  }

  function handleClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-diff-expand-line]')) return;
    const row = target?.closest<HTMLElement>('[data-diff-row]');
    if (!row) return;
    // The end of selecting text to copy is a click too.
    if (e.detail && window.getSelection()?.isCollapsed === false) return;
    void startAt(Number(row.dataset.diffRow));
  }

  async function handleKeydown(e: KeyboardEvent) {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const target = e.target as HTMLElement | null;
    if (!step || !target?.matches('.iris-diff-numbers')) return;
    e.preventDefault();
    const fromRow = Number(target.closest<HTMLElement>('[data-diff-row]')?.dataset.diffRow ?? tabRow);
    let next = fromRow + step;
    while (diff.rows[next] && !rowAnchor(diff.rows[next])) next += step;
    if (!diff.rows[next]) return;
    current = next;
    if (virtualized && revealRow(next, 'nearest')) await tick();
    body?.querySelector<HTMLElement>(`[data-diff-row="${next}"] .iris-diff-numbers`)?.focus();
  }
</script>

<div
  bind:this={scroller}
  class="iris-artifact-code"
  data-artifact-view="diff"
  onscroll={virtualized ? handleScroll : undefined}
>
  <!-- The line numbers are the buttons; a click elsewhere on the line is a shortcut to them. -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={body}
    class="iris-diff {onStart ? 'iris-diff-open' : ''}"
    style:--iris-diff-digits={digits}
    onclick={handleClick}
    onkeydown={handleKeydown}
  >
    {#if placed.missing.length > 0}
      <div bind:this={missingHost}>
        {#each placed.missing as comment (comment.id)}
          <div class="iris-comment-card"><CommentCard {comment} {version} missing /></div>
        {/each}
      </div>
    {/if}
    {#if windowSlice.topPad > 0}
      <div class="iris-diff-spacer" aria-hidden="true" style:height="{windowSlice.topPad}px"></div>
    {/if}
    {#each visibleRows as row, offset (windowSlice.start + offset)}
      {@const index = windowSlice.start + offset}
      {#if row.kind === 'gap'}
        <div class="iris-diff-gap" data-diff-gap>⋯ {row.text}</div>
      {:else if row.kind === 'note'}
        <div class="iris-diff-gap">{row.text}</div>
      {:else}
        <div class="iris-diff-row iris-diff-{row.kind}" data-diff-row={index}>
          <svelte:element
            this={onStart ? 'button' : 'span'}
            class="iris-diff-numbers"
            type={onStart ? 'button' : undefined}
            tabindex={onStart ? (index === tabRow ? 0 : -1) : undefined}
            aria-label={onStart ? `Comment on ${lineLabel(row)}` : undefined}
          >
            <span>{row.oldLine ?? ''}</span><span>{row.newLine ?? ''}</span>
          </svelte:element>
          <span class="iris-diff-sign">{SIGNS[row.kind] ?? ''}</span>
          {#if row.text.length > DIFF_LINE_DISPLAY_LIMIT}
            {@const isExpanded = expandedLines.has(index)}
            {@const display = formatDiffLineDisplay(row.text, isExpanded)}
            <button
              type="button"
              class="iris-diff-line-toggle"
              data-diff-expand-line={index}
              aria-expanded={isExpanded}
              onclick={(e) => toggleLine(index, e)}
            >
              {isExpanded ? 'Collapse line' : `Show full line (${display.sizeLabel})`}
            </button>
            <span class="iris-diff-text">{display.text}</span>
          {:else}
            <span class="iris-diff-text">{row.text}</span>
          {/if}
        </div>
        {#each placed.byRow.get(index) ?? [] as comment (comment.id)}
          <div class="iris-comment-card" data-diff-comment-row={index}><CommentCard {comment} {version} /></div>
        {/each}
      {/if}
    {/each}
    {#if windowSlice.bottomPad > 0}
      <div class="iris-diff-spacer" aria-hidden="true" style:height="{windowSlice.bottomPad}px"></div>
    {/if}
  </div>
</div>
