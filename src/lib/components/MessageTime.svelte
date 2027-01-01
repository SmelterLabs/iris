<script lang="ts">
  import { onDestroy } from 'svelte';
  import { viewport } from '../compactViewport.svelte';
  import { openMenuOf, selectionTouching } from '../contextMenu.svelte';
  import { copyMarkdown, copyText as writeClipboardText } from '../contextMenus/clipboard';
  import SidebarIcon from './SidebarIcon.svelte';
  import {
    formatFullMessageTime,
    formatMessageTime,
    messageTimeIso,
  } from '../messageTime';

  /**
   * The line that says who wrote a message and when, with its Copy button:
   * - In a reply it is the first line: the agent's name, the time, and Copy at the right.
   * - Under your message it holds the time and a Copy button with its word.
   *
   * The time is a real `<time>` element with a machine-readable `datetime`, a short label,
   * and the full date and time on hover (`title`) and keyboard focus.
   */
  interface Props {
    /** The message's time in milliseconds since the epoch; null hides it. */
    atMs: number | null;
    /** The moment the label is relative to. */
    nowMs: number;
    /** Whose message it is. */
    side: 'user' | 'assistant';
    /** The agent's name, shown in a reply. */
    name?: string | null;
    /** Message text copied by the Copy button; empty/null hides the button. */
    copyText?: string | null;
    /** The message's menu has something in it: show its button, where there is no right-click. */
    menu?: boolean;
  }

  let { atMs, nowMs, side, name = null, copyText = null, menu = false }: Props = $props();

  /** What was selected in the message when the menu button was pressed. */
  let selected = '';
  const message = (button: HTMLElement) => button.closest<HTMLElement>('[data-block-id]');

  const COPY_FEEDBACK_MS = 1600;
  let copied = $state(false);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;

  const canCopy = $derived(typeof copyText === 'string' && copyText.trim().length > 0);

  async function handleCopy() {
    if (!canCopy || !copyText) return;
    try {
      // A reply is Markdown; your own message is what you typed.
      await (side === 'assistant' ? copyMarkdown : writeClipboardText)(copyText);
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

{#if name || atMs !== null || canCopy || (menu && viewport.touch)}
  <div class="iris-msg-meta iris-msg-meta-{side}" data-message-meta={side}>
    {#if name}
      <span class="iris-msg-name" title={name} data-message-name>{name}</span>
    {/if}
    {#if atMs !== null}
      {@const full = formatFullMessageTime(atMs)}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <time
        class="iris-msg-time"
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
        {#if side === 'user' || copied}
          <span>{copied ? 'Copied' : 'Copy'}</span>
        {/if}
      </button>
    {/if}
    {#if menu && viewport.touch}
      <button
        type="button"
        class="iris-msg-copy iris-msg-more iris-focus-ring iris-wash-hover"
        aria-label="Message actions"
        aria-haspopup="menu"
        data-message-more={side}
        onpointerdown={(event) => {
          const target = message(event.currentTarget);
          selected = target ? selectionTouching(target) : '';
        }}
        onclick={(event) => {
          const target = message(event.currentTarget);
          if (target) openMenuOf(target, event.currentTarget, selected);
          selected = '';
        }}
      >
        <SidebarIcon name="kebab" size={14} />
      </button>
    {/if}
  </div>
{/if}
