<script lang="ts">
  import { untrack } from 'svelte';
  import { approvalText, chunkApprovalSegments, type ApprovalSegment } from '../approvalText';

  /**
   * Text of an approval request in a box that scrolls when it is long, says so, and reports
   * whether its end was seen. Mount a new one for another text.
   */
  interface Props {
    text: string;
    /** A command: fixed width, broken anywhere. */
    command?: boolean;
    /** The allow buttons wait until the end was in view. */
    required?: boolean;
    /** There is text below that was never in view. */
    unread?: boolean;
  }

  let { text, command = false, required = true, unread = $bindable(false) }: Props = $props();

  const shown = $derived(approvalText(text));
  const chunks = $derived(chunkApprovalSegments(shown.segments));

  let boxEl = $state<HTMLElement | null>(null);
  let linesBelow = $state(0);
  let seen = false;

  function lineHeight(box: HTMLElement): number {
    return parseFloat(getComputedStyle(box).lineHeight) || 18;
  }

  function measure() {
    if (!boxEl) return;
    const below = boxEl.scrollHeight - boxEl.clientHeight - boxEl.scrollTop;
    linesBelow = below <= 2 ? 0 : Math.max(1, Math.round(below / lineHeight(boxEl)));
    // A box without a height is not on screen: nothing of it was seen yet.
    if (linesBelow === 0 && boxEl.clientHeight > 0) seen = true;
    unread = linesBelow > 0 && !seen;
  }

  $effect(() => {
    const box = boxEl;
    if (!box) return;
    untrack(measure);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  });

  /** One page down, less a line, so that no line is skipped. */
  function showMore() {
    if (!boxEl) return;
    const line = lineHeight(boxEl);
    boxEl.scrollTop += Math.max(line, boxEl.clientHeight - line);
    measure();
  }
</script>

{#snippet segmentList(segments: readonly ApprovalSegment[])}{#each segments as segment}{#if segment.kind === 'text'}{segment.text}{:else if segment.kind === 'rtl'}<bdi>{segment.text}</bdi>{:else if segment.kind === 'gap'}<span class="italic opacity-70" data-approval-gap>{segment.text}</span>{:else}<span class="iris-tint-warn rounded px-1 font-mono" data-approval-code>{segment.text}</span>{/if}{/each}{/snippet}
{#snippet pieces()}{#if chunks}{#each chunks as chunk}<span class="iris-approval-chunk" data-approval-chunk>{#if chunk.length === 1 && chunk[0].kind === 'text'}{chunk[0].text}{:else}{@render segmentList(chunk)}{/if}</span>{/each}{:else}{@render segmentList(shown.segments)}{/if}{/snippet}

<div class="min-w-0 flex-1">
  <!-- One line on purpose: the text keeps its white space, so the markup adds none. -->
  {#if command}
    <pre bind:this={boxEl} dir="ltr" onscroll={measure} data-approval-text="command" class="max-h-28 overflow-auto font-mono text-scaled-[11px] leading-relaxed whitespace-pre-wrap break-all iris-ink">{@render pieces()}</pre>
  {:else}
    <p bind:this={boxEl} dir="ltr" onscroll={measure} data-approval-text="description" class="max-h-40 overflow-auto text-xs leading-relaxed whitespace-pre-line [overflow-wrap:anywhere] iris-muted">{@render pieces()}</p>
  {/if}
  {#if linesBelow > 0}
    <button
      type="button"
      class="iris-wash-hover mt-1 rounded px-1.5 py-0.5 text-scaled-[11px] font-medium iris-warn-ink"
      onclick={showMore}
      data-approval-more
    >
      ↓ {linesBelow} more {linesBelow === 1 ? 'line' : 'lines'} below{required && unread ? ' · read to the end to allow' : ''}
    </button>
  {/if}
  {#if shown.coded > 0}
    <p class="mt-1 text-scaled-[11px] iris-warn-ink" data-approval-coded>
      {shown.coded === 1 ? '1 character that would not show' : `${shown.coded} characters that would not show`} as written
      {shown.coded === 1 ? 'is' : 'are'} spelled out as a code, such as U+202E.
    </p>
  {/if}
</div>

<style>
  .iris-approval-chunk {
    display: block;
    content-visibility: auto;
    contain-intrinsic-block-size: auto 240px;
  }
</style>
