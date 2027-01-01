<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    DOWNLOAD_FAILURE_MS,
    DOWNLOAD_PROGRESS_MS,
    DOWNLOAD_SLOW_MS,
    DOWNLOAD_SUCCESS_MS,
    describeDownload,
    listenDownloads,
    revealDownload,
    type DownloadEvent,
    type DownloadNotice,
  } from '../downloads';

  /**
   * A small note in the bottom-right corner when a download from the chat finishes: "Downloaded
   * <name>" with **Show in folder**, or "Download failed: <name>". One note at a time, updated in
   * place: a slow download first shows "Downloading <name>…", which turns into the result.
   * A finished note fades by itself, and a "Downloading…" note with no news after a minute
   * leaves quietly; the pointer or the focus on a note holds it.
   */
  let notice = $state<DownloadNotice | null>(null);

  let slowTimer: ReturnType<typeof setTimeout> | null = null;
  let slowId: number | null = null;
  let dismissTimer: ReturnType<typeof setTimeout> | null = null;
  let dismissAt = 0;
  let held = false;
  let unlisten: (() => void) | null = null;
  let destroyed = false;

  function clearDismiss() {
    if (dismissTimer) clearTimeout(dismissTimer);
    dismissTimer = null;
  }

  function scheduleDismiss(ms: number) {
    clearDismiss();
    dismissAt = Date.now() + ms;
    if (held) return;
    dismissTimer = setTimeout(dismiss, ms);
  }

  function show(next: DownloadNotice) {
    notice = next;
    scheduleDismiss(
      next.tone === 'progress'
        ? DOWNLOAD_PROGRESS_MS
        : next.tone === 'success'
          ? DOWNLOAD_SUCCESS_MS
          : DOWNLOAD_FAILURE_MS,
    );
  }

  function dismiss() {
    clearDismiss();
    // The note leaves from under the pointer without a pointerleave.
    held = false;
    notice = null;
  }

  function handle(event: DownloadEvent) {
    const next = describeDownload(event);
    if (event.state === 'started') {
      // A quick download goes straight to its result: no "Downloading…" flash before it.
      if (slowTimer) clearTimeout(slowTimer);
      slowId = event.id;
      slowTimer = setTimeout(() => {
        slowTimer = null;
        slowId = null;
        show(next);
      }, DOWNLOAD_SLOW_MS);
      return;
    }
    if (slowId === event.id && slowTimer) {
      clearTimeout(slowTimer);
      slowTimer = null;
      slowId = null;
    }
    show(next);
  }

  function hold() {
    if (held) return;
    held = true;
    clearDismiss();
  }

  function release() {
    if (!held) return;
    held = false;
    if (notice) scheduleDismiss(Math.max(dismissAt - Date.now(), 1500));
  }

  async function showInFolder() {
    const current = notice;
    if (!current?.path) return;
    try {
      await revealDownload(current.path);
      if (notice === current) dismiss();
    } catch (err) {
      if (notice !== current) return;
      const reason = err instanceof Error ? err.message : String(err);
      show({ ...current, tone: 'error', text: reason || 'Could not show the file.', path: null });
    }
  }

  onMount(() => {
    void listenDownloads(handle).then((stop) => {
      if (destroyed) stop();
      else unlisten = stop;
    });
  });

  onDestroy(() => {
    destroyed = true;
    unlisten?.();
    if (slowTimer) clearTimeout(slowTimer);
    clearDismiss();
  });
</script>

{#if notice}
  <div class="pointer-events-none fixed bottom-10 right-4 z-[70] flex max-w-[calc(100vw-2rem)] justify-end" data-phone-ui>
    <div
      role="status"
      aria-live="polite"
      data-testid="download-toast"
      data-tone={notice.tone}
      class="iris-float iris-ink pointer-events-auto flex min-w-0 max-w-[24rem] items-center gap-2 py-1 pl-3 pr-1 text-xs"
      onpointerenter={hold}
      onpointerleave={release}
      onfocusin={hold}
      onfocusout={release}
    >
      <span
        class="inline-block h-2 w-2 shrink-0 rounded-full {notice.tone === 'success'
          ? 'bg-emerald-400'
          : notice.tone === 'error'
            ? 'bg-rose-400'
            : 'bg-sky-400 motion-safe:animate-pulse'}"
        data-step-motion
        aria-hidden="true"
      ></span>
      <span class="min-w-0 truncate" title={notice.text}>{notice.text}</span>
      {#if notice.tone === 'success' && notice.path}
        <button
          type="button"
          class="iris-control shrink-0 px-2 py-0.5 text-scaled-[11px] font-medium"
          onclick={showInFolder}
        >
          Show in folder
        </button>
      {/if}
      <button
        type="button"
        class="shrink-0 rounded px-1.5 py-0.5 text-scaled-[11px] opacity-60 transition-opacity hover:opacity-100"
        aria-label="Dismiss download notice"
        title="Dismiss"
        onclick={dismiss}
      >
        ×
      </button>
    </div>
  </div>
{/if}
