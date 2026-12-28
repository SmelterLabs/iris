<script lang="ts">
  import { untrack } from 'svelte';
  import { approvalText } from '../approvalText';

  /**
   * Text of an approval request in a box that scrolls when it is long, says so, and reports
   * whether its end was seen. Mount a new one for another text.
   */
  interface Props {
    text: string;
    /** A command: fixed width, broken anywhere. */
    command?: boolean;
    /**
     * `summary`: the line that says what is asked. `quote`: the agent's own words, a few lines
     * at a time. `quiet`: text that stands behind the rest.
     */
    look?: 'plain' | 'summary' | 'quote' | 'quiet';
    /** A heading; the way to the rest of the text then stands beside it, which saves a line. */
    label?: string;
    /** The allow buttons wait until the end was in view. */
    required?: boolean;
    /** There is text below that was never in view. */
    unread?: boolean;
  }

  let { text, command = false, look = 'plain', label, required = true, unread = $bindable(false) }: Props = $props();

  const LOOKS = {
    plain: 'max-h-40 text-xs iris-muted',
    summary: 'max-h-40 text-scaled-[13px] font-medium iris-ink',
    quote: 'max-h-[3lh] compact:max-h-[2lh] text-xs iris-muted',
    quiet: 'max-h-40 text-scaled-[11px] iris-dim',
  };

  const shown = $derived(approvalText(text));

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

{#snippet pieces()}{#each shown.segments as segment}{#if segment.kind === 'text'}{segment.text}{:else if segment.kind === 'rtl'}<bdi>{segment.text}</bdi>{:else if segment.kind === 'gap'}<span class="italic opacity-70" data-approval-gap>{segment.text}</span>{:else}<span class="iris-tint-warn rounded px-1 font-mono" data-approval-code>{segment.text}</span>{/if}{/each}{/snippet}

{#snippet more()}
  {#if linesBelow > 0}
    <button
      type="button"
      class="iris-wash-hover rounded px-1.5 py-0.5 text-scaled-[11px] font-medium iris-warn-ink {label ? 'iris-tap shrink-0' : 'mt-1'}"
      onclick={showMore}
      data-approval-more
    >
      ↓ {linesBelow} more {linesBelow === 1 ? 'line' : 'lines'} below{required && unread ? ' · read to the end to allow' : ''}
    </button>
  {/if}
{/snippet}

<div class="min-w-0 flex-1">
  {#if label}
    <div class="flex items-baseline justify-between gap-2">
      <span class="text-scaled-[11px] iris-dim">{label}</span>
      {@render more()}
    </div>
  {/if}
  <!-- One line on purpose: the text keeps its white space, so the markup adds none. -->
  {#if command}
    <pre bind:this={boxEl} dir="ltr" onscroll={measure} data-approval-text="command" class="max-h-28 overflow-auto font-mono text-scaled-[11px] leading-relaxed whitespace-pre-wrap break-all iris-ink">{@render pieces()}</pre>
  {:else}
    <p bind:this={boxEl} dir="ltr" onscroll={measure} data-approval-text={look === 'summary' || look === 'quote' ? look : 'description'} class="overflow-auto leading-relaxed whitespace-pre-line [overflow-wrap:anywhere] {LOOKS[look]}">{@render pieces()}</p>
  {/if}
  {#if !label}{@render more()}{/if}
  {#if shown.coded > 0}
    <p class="mt-1 text-scaled-[11px] iris-warn-ink" data-approval-coded>
      {shown.coded === 1 ? '1 character that would not show' : `${shown.coded} characters that would not show`} as written
      {shown.coded === 1 ? 'is' : 'are'} spelled out as a code, such as U+202E.
    </p>
  {/if}
</div>
