<script lang="ts">
  import type { Snippet } from 'svelte';
  import { bubbleAreaStyle } from '../chatBubbles';
  import { chatAreaStyle, type ChatWidthMode } from '../chatWidth';
  import { textScaleStyle } from '../textZoom';
  import { viewport } from '../compactViewport.svelte';

  /**
   * Root box of the chat area. It is a flex child that may shrink (`min-width: 0`), and it
   * carries the chat width limit and the bubble width limit as custom properties, so
   * everything inside sizes itself from this box. A panel placed next to it only has to
   * take space: the chat follows.
   *
   * It is also the root of the chat text size: sizes inside derive from the scale set
   * here, while the column limit and its gutters are in rem and keep their width.
   */
  interface Props {
    chatWidth: ChatWidthMode;
    /** Text size of the chat in percent (see `textZoom.ts`). */
    textSize?: number;
    children: Snippet;
  }

  let { chatWidth, textSize = 100, children }: Props = $props();
</script>

<div
  class="iris-chat-area iris-text-scale flex min-h-0 flex-1 flex-col"
  data-chat-width={chatWidth}
  data-zoom-region="chat"
  style="{chatAreaStyle(chatWidth)} {bubbleAreaStyle()} {textScaleStyle(textSize)}{viewport.compact
    ? ' --iris-chat-gutter: 0.75rem;'
    : ''}"
>
  {@render children()}
</div>
