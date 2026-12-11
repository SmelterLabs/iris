<script lang="ts">
  import { formatFullMessageTime, formatMessageTime, messageTimeIso } from '../messageTime';

  /**
   * The timestamp of one chat bubble: a real `<time>` element with a machine-readable
   * `datetime`, a short label, and the full date and time on hover (`title`) and on
   * keyboard focus (the `data-full` note drawn by `.iris-msg-time` in `app.css`).
   *
   * It is positioned outside the bubble's box and takes no space, so a bubble has the
   * same size with and without it. It has no timer: `nowMs` comes from the chat and
   * changes once a day.
   */
  interface Props {
    /** The message's time in milliseconds since the epoch. */
    atMs: number;
    /** The moment the label is relative to. */
    nowMs: number;
    /** Which edge of the chat column the bubble is anchored to. */
    side: 'user' | 'assistant';
  }

  let { atMs, nowMs, side }: Props = $props();

  const label = $derived(formatMessageTime(atMs, nowMs));
  const full = $derived(formatFullMessageTime(atMs));
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<time
  class="iris-msg-time iris-msg-time-{side}"
  datetime={messageTimeIso(atMs)}
  title={full}
  aria-label={full}
  data-full={full}
  data-message-time={side}
  tabindex="0">{label}</time
>
