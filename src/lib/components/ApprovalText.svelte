<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { approvalText } from '../approvalText';

  /**
   * Text of an approval request in a box that scrolls when it is long, says so, and reports
   * whether its end was seen. Mount a new one for another text.
   */
  interface Props {
    text: string;
    /** A command: fixed width. Its words stay whole, an option with its dashes too. */
    command?: boolean;
    /**
     * `summary`: the line that says what is asked. `quote`: the agent's own words, a few lines
     * at a time. `quiet`: text that stands behind the rest. `ask`: what a command would do.
     */
    look?: 'plain' | 'summary' | 'quote' | 'quiet' | 'ask';
    /** A heading; the way to the rest of the text then stands beside it, which saves a line. */
    label?: string;
    /** There is text below that was never in view. */
    unread?: boolean;
    /** How many lines of it. */
    unreadLines?: number;
  }

  let {
    text,
    command = false,
    look = 'plain',
    label,
    unread = $bindable(false),
    unreadLines = $bindable(0),
  }: Props = $props();

  const LOOKS = {
    plain: 'max-h-40 text-xs iris-muted',
    summary: 'max-h-40 text-scaled-[13px] font-medium iris-ink',
    quote: 'max-h-[3lh] compact:max-h-[2lh] text-xs iris-muted',
    quiet: 'max-h-40 text-scaled-[11px] iris-dim',
    ask: 'max-h-40 text-xs iris-ask-ink',
  };

  const shown = $derived(approvalText(text));

  /** An option (`--hard`) at every odd place: a line may end after a dash, but not inside one. */
  const OPTION = /((?<!\S)-[^\s]+)/;

  let boxEl = $state<HTMLElement | null>(null);
  let linesBelow = $state(0);
  /** The height `showRest` gave the box: a share of the window, so that it shrinks with it. */
  let grownTo = $state<string | null>(null);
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
    unreadLines = unread ? linesBelow : 0;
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

  /** Opens the box by up to `room` pixels; without room for that, moves on to the unread part. */
  export function showRest(room: number) {
    if (!boxEl) return;
    const hidden = boxEl.scrollHeight - boxEl.clientHeight;
    if (hidden > 0 && room >= Math.min(hidden, 2 * lineHeight(boxEl))) {
      const height = Math.ceil(boxEl.clientHeight + Math.min(hidden, room));
      grownTo = `${(height / window.innerHeight) * 100}vh`;
      void tick().then(measure);
    } else {
      showMore();
    }
    // On a phone the area around the card scrolls: what was opened has to be on screen.
    void tick().then(() => boxEl?.scrollIntoView?.({ block: 'nearest' }));
  }
</script>

{#snippet pieces()}{#each shown.segments as segment}{#if segment.kind === 'text'}{#if command}{#each segment.text.split(OPTION) as part, i}{#if i % 2}<span class="inline-block max-w-full">{part}</span>{:else}{part}{/if}{/each}{:else}{segment.text}{/if}{:else if segment.kind === 'rtl'}<bdi>{segment.text}</bdi>{:else if segment.kind === 'gap'}<span class="italic opacity-70" data-approval-gap>{segment.text}</span>{:else}<span class="iris-tint-warn rounded px-1 font-mono" data-approval-code>{segment.text}</span>{/if}{/each}{/snippet}

{#snippet more()}
  {#if linesBelow > 0}
    <button
      type="button"
      class="iris-wash-hover rounded px-1.5 py-0.5 text-scaled-[11px] font-medium iris-warn-ink {label ? 'iris-tap shrink-0' : 'mt-1'}"
      onclick={showMore}
      data-approval-more
    >
      ↓ {linesBelow} more {linesBelow === 1 ? 'line' : 'lines'} below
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
    <pre bind:this={boxEl} dir="ltr" onscroll={measure} data-approval-text="command" style:max-height={grownTo} class="scroll-mt-4 max-h-28 overflow-auto font-mono text-scaled-[11px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] iris-ink">{@render pieces()}</pre>
  {:else}
    <p bind:this={boxEl} dir="ltr" onscroll={measure} data-approval-text={look === 'summary' || look === 'quote' ? look : 'description'} style:max-height={grownTo} class="scroll-mt-4 overflow-auto leading-relaxed whitespace-pre-line [overflow-wrap:anywhere] {LOOKS[look]}">{@render pieces()}</p>
  {/if}
  {#if !label}{@render more()}{/if}
  {#if shown.coded > 0}
    <p class="mt-1 text-scaled-[11px] iris-warn-ink" data-approval-coded>
      {shown.coded === 1 ? '1 character that would not show' : `${shown.coded} characters that would not show`} as written
      {shown.coded === 1 ? 'is' : 'are'} spelled out as a code, such as U+202E.
    </p>
  {/if}
</div>
