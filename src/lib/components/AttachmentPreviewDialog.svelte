<script lang="ts" module>
  /** What the dialog shows once it has loaded. */
  export type PreviewContent =
    | { kind: 'image'; url: string }
    | { kind: 'text'; text: string; truncated: boolean }
    | { kind: 'none' };

  export interface PreviewSubject {
    title: string;
    /** Lines under the title: type, size, where the file is. */
    details: string[];
    load: () => Promise<PreviewContent>;
  }
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    subject: PreviewSubject | null;
    onClose: () => void;
  }

  let { subject, onClose }: Props = $props();

  let content = $state<PreviewContent | null>(null);
  let error = $state<string | null>(null);
  let closeEl = $state<HTMLButtonElement | null>(null);
  let returnFocusTo: HTMLElement | null = null;

  $effect(() => {
    const current = subject;
    content = null;
    error = null;
    if (!current) {
      returnFocusTo?.focus();
      returnFocusTo = null;
      return;
    }
    returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let cancelled = false;
    void tick().then(() => closeEl?.focus());
    current
      .load()
      .then((loaded) => {
        if (!cancelled) content = loaded;
      })
      .catch((err) => {
        if (!cancelled) error = err instanceof Error ? err.message : String(err);
      });
    return () => {
      cancelled = true;
    };
  });

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab') {
      // The close button is the only control.
      e.preventDefault();
      closeEl?.focus();
    }
  }
</script>

<!-- Esc closes the preview even when focus has left the dialog. -->
<svelte:window
  onkeydown={(e) => {
    if (subject && e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }}
/>

{#if subject}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-6"
    data-attachment-preview
    onclick={onClose}
    onkeydown={handleKeydown}
  >
    <div
      class="iris-float flex max-h-full w-full max-w-4xl flex-col p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Preview of {subject.title}"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-2 flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h2 class="truncate text-sm font-semibold iris-ink">{subject.title}</h2>
          {#each subject.details as line}
            <p class="break-all text-[11px] iris-dim">{line}</p>
          {/each}
        </div>
        <button
          bind:this={closeEl}
          type="button"
          class="iris-wash-hover iris-focus-ring grid size-6 shrink-0 place-items-center rounded iris-dim"
          aria-label="Close preview"
          title="Close (Esc)"
          onclick={onClose}
        >
          <SidebarIcon name="close" size={12} />
        </button>
      </div>

      <div class="min-h-0 flex-1 overflow-auto">
        {#if error}
          <div class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{error}</div>
        {:else if !content}
          <div class="iris-skeleton h-40 animate-pulse rounded-lg"></div>
        {:else if content.kind === 'image'}
          <img src={content.url} alt={subject.title} class="mx-auto max-h-[75vh] max-w-full rounded-lg object-contain" />
        {:else if content.kind === 'text'}
          <pre class="iris-card-subtle whitespace-pre-wrap break-words p-3 font-mono text-[11.5px] leading-relaxed iris-text">{content.text}</pre>
          {#if content.truncated}
            <p class="mt-1.5 text-[11px] iris-dim">Only the beginning is shown. The whole file is sent.</p>
          {/if}
        {:else}
          <p class="px-1 py-4 text-xs iris-muted">There is no preview for this kind of item.</p>
        {/if}
      </div>
    </div>
  </div>
{/if}
