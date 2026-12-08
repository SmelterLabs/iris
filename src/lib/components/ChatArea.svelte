<script lang="ts">
  import type { Snippet } from 'svelte';
  import { chatAreaStyle, type ChatWidthMode } from '../chatWidth';

  /**
   * Root box of the chat area. It is a flex child that may shrink (`min-width: 0`), and it
   * carries the chat width limit as a custom property, so everything inside sizes itself
   * from this box. A panel placed next to it only has to take space: the chat follows.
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
  style={chatAreaStyle(chatWidth)}
>
  {@render children()}
</div>
