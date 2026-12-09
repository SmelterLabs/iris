<script lang="ts">
  import type { Snippet } from 'svelte';
  import { bubbleAreaStyle } from '../chatBubbles';
  import { chatAreaStyle, type ChatWidthMode } from '../chatWidth';

  /**
   * Root box of the chat area. It is a flex child that may shrink (`min-width: 0`), and it
   * carries the chat width limit and the bubble width limit as custom properties, so
   * everything inside sizes itself from this box. A panel placed next to it only has to
   * take space: the chat follows.
   */
  interface Props {
    chatWidth: ChatWidthMode;
    children: Snippet;
  }

  let { chatWidth, children }: Props = $props();
</script>

<div
  class="iris-chat-area flex min-h-0 flex-1 flex-col"
  data-chat-width={chatWidth}
  style="{chatAreaStyle(chatWidth)} {bubbleAreaStyle()}"
>
  {@render children()}
</div>
