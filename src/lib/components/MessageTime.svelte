<script lang="ts">
  import { onDestroy } from 'svelte';
  import { copyText as writeClipboardText } from '../contextMenus/clipboard';
  import {
    formatFullMessageTime,
    formatMessageTime,
    formatMessageUsageLabel,
    messageTimeIso,
  } from '../messageTime';

  /**
   * The metadata and actions of one chat bubble:
   * - A real `<time>` element beside the bubble with a machine-readable `datetime`, a short
   *   label, and the full date and time on hover (`title`) and keyboard focus.
   * - An inline Copy button beside the bubble with a real SVG icon and brief "Copied" state.
   * - An optional compact Usage pill (`Usage 77.4k tok`) backed by per-turn token metrics,
   *   wired to open the Context & Usage drill-down when clicked.
   */
  interface Props {
    /** The message's time in milliseconds since the epoch. */
    atMs: number | null;
    /** The moment the label is relative to. */
    nowMs: number;
    /** Which edge of the chat column the bubble is anchored to. */
    side: 'user' | 'assistant';
    /** Message text copied by the inline Copy button; empty/null hides the button. */
    copyText?: string | null;
    /** Per-turn token total for the optional Usage pill; null/non-positive hides it. */
    usageTokens?: number | null;
    /** Whether the optional Usage pill is enabled in Settings (default on). */
    showUsage?: boolean;
    /** Invoked when the user clicks the Usage pill to inspect context and usage details. */
    onOpenUsage?: (() => void) | null;
  }

  let {
    atMs,
    nowMs,
    side,
    copyText = null,
    usageTokens = null,
    showUsage = true,
    onOpenUsage = null,
  }: Props = $props();

  const COPY_FEEDBACK_MS = 1600;
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  const canCopy = $derived(typeof copyText === 'string' && copyText.trim().length > 0);
  const usageLabel = $derived(showUsage ? formatMessageUsageLabel(usageTokens) : null);

  async function handleCopy() {
    if (!canCopy || !copyText) return;
    try {
      await writeClipboardText(copyText);
      copied = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copied = false;
        copiedTimer = null;
      }, COPY_FEEDBACK_MS);
    } catch {
      // Clipboard write may be refused in restricted contexts; leave state unchanged.
    }
  }

  onDestroy(() => {
    if (copiedTimer) clearTimeout(copiedTimer);
  });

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
{#if canCopy}
  <button
    type="button"
    class="iris-msg-copy iris-focus-ring iris-wash-hover"
    class:iris-msg-copy-only={atMs === null}
    class:iris-msg-copy-done={copied}
    aria-label={copied ? 'Copied' : 'Copy message'}
    title={copied ? 'Copied' : 'Copy message'}
    data-message-copy={side}
    data-copied={copied ? 'true' : undefined}
    onclick={() => void handleCopy()}
  >
    {#if copied}
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
      </svg>
      <span class="iris-msg-copy-feedback">Copied</span>
    {:else}
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.5" />
        <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v6A1.5 1.5 0 0 0 4 11.5h1.5" />
      </svg>
    {/if}
  </button>
{/if}
{#if usageLabel}
  <div class="iris-msg-footer" data-message-footer>
    <button
      type="button"
      class="iris-msg-usage iris-focus-ring iris-wash-hover"
      data-message-usage
      title="View context and usage details"
      aria-label="{usageLabel}. View context and usage details"
      onclick={() => onOpenUsage?.()}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M3 13V9M8 13V3M13 13V6" />
      </svg>
      <span>{usageLabel}</span>
    </button>
  </div>
{/if}
