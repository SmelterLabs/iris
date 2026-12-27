<script lang="ts" module>
  /** What the dialog shows once it has loaded. */
  export type PreviewContent =
    | { kind: 'image'; url: string }
    | { kind: 'text'; text: string; truncated: boolean }
    | { kind: 'none' };

  export type PreviewSubject =
    | { title: string; fullscreen: true; video: HTMLVideoElement }
    | {
        title: string;
        fullscreen?: boolean;
        /** Lines under the title in the attachment dialog. */
        details: string[];
        load: () => Promise<PreviewContent>;
      };

  /** Previews above this length split into content-visibility chunks to defer off-screen layout. */
  export const TEXT_PREVIEW_CHUNK_THRESHOLD = 8192;
  const TEXT_PREVIEW_CHUNK_TARGET = 4096;
  const TEXT_PREVIEW_CHUNK_MIN = 1024;

  /**
   * Splits large text previews into newline-aligned chunks (with a surrogate-pair-safe
   * hard cap for long single lines), preserving exact concatenation.
   * Returns `null` when the text is small enough to render directly.
   */
  export function chunkPreviewText(
    text: string,
    target = TEXT_PREVIEW_CHUNK_TARGET,
    threshold = TEXT_PREVIEW_CHUNK_THRESHOLD,
  ): string[] | null {
    if (text.length <= threshold || target <= 0) return null;
    const chunks: string[] = [];
    const minSplit = Math.min(TEXT_PREVIEW_CHUNK_MIN, Math.floor(target / 4));
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + target);
      if (end < text.length) {
        const nl = text.lastIndexOf('\n', end);
        if (nl >= start + minSplit) {
          end = nl + 1;
        } else {
          const prev = text.charCodeAt(end - 1);
          const next = text.charCodeAt(end);
          if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
            end += 1;
          }
          if (end < text.length) {
            const after = text.charCodeAt(end);
            if (after === 0x0a) {
              end += 1;
            } else if (after === 0x0d && text.charCodeAt(end + 1) === 0x0a) {
              end += 2;
            }
          }
        }
      }
      chunks.push(text.slice(start, end));
      start = end;
    }
    return chunks.length > 1 ? chunks : null;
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
  const textChunks = $derived(content?.kind === 'text' ? chunkPreviewText(content.text) : null);

  $effect(() => {
    const current = subject;
    content = null;
    error = null;
    if (!current) {
      returnFocusTo?.focus({ preventScroll: true });
      returnFocusTo = null;
      return;
    }
    if ('video' in current) return;
    if (!current.fullscreen) {
      returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => closeEl?.focus());
    }
    let cancelled = false;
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

  function present(stage: HTMLDivElement, current: PreviewSubject) {
    const dialog = stage.parentElement as HTMLDialogElement;
    const video = 'video' in current ? current.video : null;
    const opener = video ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    // Swap in one operation. Inserting a spacer before the focused video
    // first lets scroll anchoring shift the transcript by a whole player.
    const spacer = document.createElement('span');
    if (video) {
      const size = getComputedStyle(video);
      spacer.style.display = 'block';
      spacer.style.height = size.height;
      spacer.style.width = size.width;
      video.tabIndex = 0;
      video.replaceWith(spacer);
      stage.append(video);
      video.addEventListener('error', onClose);
    }
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    (video ?? closeEl)?.focus({ preventScroll: true });
    let entered = false;
    function changed() {
      if (document.fullscreenElement === stage) entered = true;
      else if (entered && !document.fullscreenElement) onClose();
    }
    document.addEventListener('fullscreenchange', changed);
    // Embedded webviews can decline fullscreen. The modal still fills the viewport.
    void stage.requestFullscreen?.().catch(() => {});
    return {
      destroy() {
        document.removeEventListener('fullscreenchange', changed);
        if (document.fullscreenElement === stage) void document.exitFullscreen().catch(() => {});
        if (video) {
          video.removeEventListener('error', onClose);
          spacer.replaceWith(video);
        }
        dialog.close?.();
        if (opener?.isConnected) opener.focus({ preventScroll: true });
      },
    };
  }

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

{#if subject?.fullscreen}
  {#key subject}
    <dialog
      class="iris-media-viewer"
      data-attachment-preview
      aria-modal="true"
      aria-label={subject.title}
      oncancel={(e) => { e.preventDefault(); onClose(); }}
    >
      <div class="iris-media-stage" use:present={subject}>
        <button
          type="button"
          aria-label="Exit fullscreen"
          title="Exit fullscreen (Esc)"
          class="iris-focus-ring"
          onclick={onClose}
          bind:this={closeEl}
        >
          <SidebarIcon name="close" size={20} />
        </button>
        {#if error}
          <p role="alert">{error}</p>
        {:else if !content && !('video' in subject)}
          <p role="status">Loading…</p>
        {:else if content?.kind === 'image'}
          <img src={content.url} alt={subject.title} onerror={() => error = 'Image could not be displayed.'} />
        {/if}
      </div>
    </dialog>
  {/key}
{:else if subject}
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
          <pre class="iris-card-subtle whitespace-pre-wrap break-words p-3 font-mono text-[11.5px] leading-relaxed iris-text">{#if textChunks}{#each textChunks as chunk, index (index)}<span class="iris-preview-chunk" data-preview-chunk>{chunk}</span>{/each}{:else}{content.text}{/if}</pre>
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

<style>
  .iris-media-viewer {
    margin: 0;
    padding: 0;
    border: 0;
    max-width: none;
    max-height: none;
    overflow: hidden;
  }
  .iris-media-stage {
    display: grid;
    place-items: center;
    width: 100vw;
    height: 100dvh;
    background: #090a0d;
    color: white;
  }
  .iris-media-stage img,
  .iris-media-stage :global(video) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .iris-media-stage button {
    position: absolute;
    top: 1rem;
    right: 1rem;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    border: 1px solid #fff5;
    border-radius: 50%;
    background: #000b;
    cursor: pointer;
  }
  .iris-media-stage button:hover { background: #333; }
  .iris-preview-chunk {
    display: block;
    content-visibility: auto;
    contain-intrinsic-block-size: auto 720px;
  }
</style>
