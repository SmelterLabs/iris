<script lang="ts">
  import { formatFullMessageTime, formatMessageTime, messageTimeIso } from '../messageTime';
  import type { SavedBoundary } from '../transcript';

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
    atMs: number | null;
    boundary?: SavedBoundary;
    forking: boolean;
    reason?: string | null;
    onFork: (boundary: SavedBoundary) => void;
    /** The moment the label is relative to. */
    nowMs: number;
    /** Which edge of the chat column the bubble is anchored to. */
    side: 'user' | 'assistant';
  }

  let { atMs, nowMs, side, boundary, forking, reason, onFork }: Props = $props();
  const reasonId = $props.id();

  // Only the focused time needs geometry. A short first bubble can be too
  // close to the scroll edge for the full date to fit above it.
  let focusedTime = $state<HTMLTimeElement | null>(null);
  $effect(() => {
    const time = focusedTime;
    if (!time || atMs === null) return;
    const scroll = time.closest('[data-transcript-scroll]');
    if (!scroll) return;
    const place = () => {
      const bounds = scroll.getBoundingClientRect();
      const rect = time.getBoundingClientRect();
      const roomAbove = rect.top - bounds.top;
      time.classList.toggle('iris-time-below', roomAbove < 88 && roomAbove < bounds.bottom - rect.bottom);
      const left = rect.right - bounds.left;
      const right = bounds.right - rect.left;
      time.classList.toggle('iris-time-right', right > left);
      time.style.setProperty('--iris-hint-space', `${Math.max(left, right) - 12}px`);
    };
    place();
    scroll.addEventListener('scroll', place);
    window.addEventListener('resize', place);
    return () => {
      scroll.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  });
</script>

{#if atMs !== null}
  {@const full = formatFullMessageTime(atMs)}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <time
    class="iris-msg-time iris-msg-time-{side}"
    datetime={messageTimeIso(atMs)}
    title={full}
    aria-label={full}
    data-full={full}
    data-message-time={side}
    onfocus={(event) => (focusedTime = event.currentTarget)}
    onblur={() => (focusedTime = null)}
    tabindex="0">{formatMessageTime(atMs, nowMs)}</time>
{/if}
{#if boundary}
  <button
    type="button"
    class="iris-msg-fork iris-focus-ring iris-wash-hover"
    class:iris-msg-fork-only={atMs === null}
    aria-label="Fork from here"
    aria-describedby={reason ? reasonId : undefined}
    title="Fork from here"
    disabled={forking}
    onclick={(event) => { if (boundary && event.detail < 2) onFork(boundary); }}
  >
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <circle cx="4" cy="3" r="1.75" />
      <circle cx="4" cy="13" r="1.75" />
      <circle cx="12" cy="3" r="1.75" />
      <path d="M4 4.75v6.5M12 4.75C12 10 4 6.5 4 11" />
    </svg>
  </button>
  {#if reason}<span hidden id={reasonId}>{reason}</span>{/if}
{/if}
