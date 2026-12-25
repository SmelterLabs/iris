<script lang="ts">
  import { tick } from 'svelte';
  import { locateLine, rowAnchor, type DiffRow, type ParsedDiff } from '../diffLines';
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

  /** Lines drawn at first and with each "Show more": a change can have tens of thousands. */
  const PAGE = 2000;
  const SIGNS: Partial<Record<DiffRow['kind'], string>> = { added: '+', removed: '−' };

  let body = $state<HTMLElement | null>(null);
  let pages = $state(1);
  /** The one line number that the Tab key reaches; the arrow keys move it. */
  let current = $state(0);

  const placed = $derived.by(() => {
    const byRow = new Map<number, FileComment[]>();
    const missing: FileComment[] = [];
    for (const comment of comments) {
      const row = comment.anchor.kind === 'line' ? locateLine(diff.rows, comment.anchor) : -1;
      if (row < 0) missing.push(comment);
      else byRow.set(row, [...(byRow.get(row) ?? []), comment]);
    }
    return { byRow, missing };
  });
  const shown = $derived(Math.max(pages * PAGE, ...[...placed.byRow.keys()].map((row) => row + 1)));
  const rows = $derived(diff.rows.slice(0, shown));
  const digits = $derived(
    String(diff.rows.reduce((max, row) => Math.max(max, row.oldLine ?? 0, row.newLine ?? 0), 0)).length,
  );
  const tabRow = $derived(
    rows[current] && rowAnchor(rows[current]) ? current : rows.findIndex((row) => rowAnchor(row)),
  );

  function lineLabel(row: DiffRow): string {
    return row.newLine === null ? `removed line ${row.oldLine}` : `line ${row.newLine}`;
  }

  async function startAt(index: number) {
    const anchor = rows[index] && rowAnchor(rows[index]);
    if (!anchor || !onStart) return;
    current = index;
    const id = onStart(anchor);
    await tick();
    const card = body?.querySelector<HTMLElement>(`[data-comment="${id}"]`);
    card?.querySelector('textarea')?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: 'nearest' });
  }

  function handleClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    const row = target?.closest<HTMLElement>('[data-diff-row]');
    if (!row) return;
    // The end of selecting text to copy is a click too.
    if (e.detail && window.getSelection()?.isCollapsed === false) return;
    void startAt(Number(row.dataset.diffRow));
  }

  function handleKeydown(e: KeyboardEvent) {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step || !(e.target as HTMLElement).matches('.iris-diff-numbers')) return;
    e.preventDefault();
    let next = tabRow + step;
    while (rows[next] && !rowAnchor(rows[next])) next += step;
    if (!rows[next]) return;
    current = next;
    body?.querySelector<HTMLElement>(`[data-diff-row="${next}"] .iris-diff-numbers`)?.focus();
  }
</script>

<div class="iris-artifact-code" data-artifact-view="diff">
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
    {#each placed.missing as comment (comment.id)}
      <div class="iris-comment-card"><CommentCard {comment} {version} missing /></div>
    {/each}
    {#each rows as row, index (index)}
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
          <span class="iris-diff-text">{row.text}</span>
        </div>
        {#each placed.byRow.get(index) ?? [] as comment (comment.id)}
          <div class="iris-comment-card"><CommentCard {comment} {version} /></div>
        {/each}
      {/if}
    {/each}
    {#if rows.length < diff.rows.length}
      <button type="button" class="iris-diff-more" data-diff-more onclick={() => (pages += 1)}>
        Show more lines ({(diff.rows.length - rows.length).toLocaleString()} left)
      </button>
    {/if}
  </div>
</div>
