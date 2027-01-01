<script module lang="ts">
  export type PreviewDemoAction =
    | 'waiting-list'
    | 'diff-artifact'
    | 'trigger-approval'
    | 'trigger-fallback'
    | 'trigger-compact';

  export const IRIS_RELEASES_URL = 'https://github.com/SmelterLabs/iris/releases';
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { portal } from '../menuKeys';

  interface Props {
    onDemo: (action: PreviewDemoAction) => void;
    releasesUrl?: string;
  }

  let { onDemo, releasesUrl = IRIS_RELEASES_URL }: Props = $props();

  const POPOVER_ID = 'iris-preview-mode-popover';
  const GAP = 8;
  const MAX_WIDTH = 356;

  interface PopoverPlace {
    left: number;
    top: number;
    width: number;
    maxHeight: string;
  }

  let open = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  let place = $state<PopoverPlace>({ left: GAP, top: 44, width: MAX_WIDTH, maxHeight: '80dvh' });

  function computePlace(): PopoverPlace {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const width = Math.min(MAX_WIDTH, Math.max(240, vw - 2 * GAP));
    const box = triggerEl?.getBoundingClientRect();
    if (!box) {
      return { left: GAP, top: 44, width, maxHeight: `calc(100dvh - ${44 + GAP}px)` };
    }
    const left = Math.max(GAP, Math.min(Math.round(box.left), vw - width - GAP));
    const top = Math.max(GAP, Math.round(box.bottom + GAP));
    return {
      left,
      top,
      width,
      maxHeight: `calc(100dvh - ${top + GAP}px)`,
    };
  }

  function close(restoreFocus = false) {
    open = false;
    if (restoreFocus && triggerEl?.isConnected) {
      triggerEl.focus();
    }
  }

  function choose(action: PreviewDemoAction) {
    open = false;
    onDemo(action);
  }

  $effect(() => {
    if (!open) return;
    untrack(() => {
      place = computePlace();
    });
    void tick().then(() => {
      panelEl?.focus();
    });

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelEl?.contains(target) || triggerEl?.contains(target)) return;
      close(false);
    };
    const onKeydown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    const onResize = () => {
      place = computePlace();
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeydown, true);
      window.removeEventListener('resize', onResize);
    };
  });
</script>

<button
  bind:this={triggerEl}
  type="button"
  class="iris-tint-info iris-tap iris-focus-ring inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-scaled-[10.5px] font-medium transition hover:opacity-90"
  data-testid="preview-mode-badge"
  aria-haspopup="dialog"
  aria-expanded={open}
  aria-controls={open ? POPOVER_ID : undefined}
  title="Preview mode: sample data only. Click for interactive demos and download link."
  onclick={() => (open = !open)}
>
  <span>Preview<span class="hidden sm:inline">&nbsp;mode</span></span>
  <svg
    viewBox="0 0 12 12"
    class="h-2.5 w-2.5 shrink-0 opacity-80 transition-transform {open ? 'rotate-180' : ''}"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M3 4.5 6 7.5 9 4.5" />
  </svg>
</button>

{#if open}
  <div
    bind:this={panelEl}
    id={POPOVER_ID}
    use:portal
    role="dialog"
    aria-label="Preview mode guide"
    tabindex="-1"
    data-preview-popover
    class="iris-float fixed z-[65] flex flex-col overflow-hidden text-xs iris-text focus:outline-none"
    style="left: {place.left}px; top: {place.top}px; width: {place.width}px; max-height: {place.maxHeight};"
  >
    <div class="iris-hairline-b flex shrink-0 items-start justify-between gap-2 px-3.5 py-2.5">
      <div class="min-w-0">
        <h3 class="text-xs font-semibold iris-ink">Preview mode</h3>
        <p class="mt-0.5 text-scaled-[11px] leading-snug iris-muted">
          Interactive sample workspace running in your browser. Nothing reaches a gateway, and reloading resets changes.
        </p>
      </div>
      <button
        type="button"
        class="iris-wash-hover iris-focus-ring shrink-0 rounded px-1.5 py-0.5 text-sm leading-none iris-dim"
        aria-label="Close"
        title="Close (Esc)"
        onclick={() => close(true)}
      >
        ×
      </button>
    </div>

    <div class="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
      <p class="px-2 pb-0.5 pt-0.5 text-scaled-[10.5px] font-medium uppercase tracking-wide iris-dim">
        Try in this demo
      </p>

      <button
        type="button"
        class="iris-row iris-focus-ring flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left"
        data-preview-demo="waiting-list"
        onclick={() => choose('waiting-list')}
      >
        <span class="iris-dot-warn-glow mt-1.5 h-2 w-2 shrink-0 rounded-full" aria-hidden="true"></span>
        <span class="min-w-0 flex-1">
          <span class="block text-xs font-medium iris-ink">Multi-host Waiting List &amp; live countdown</span>
          <span class="mt-0.5 block text-scaled-[11px] leading-snug iris-muted">
            Start a 20s approval countdown alongside pending approvals from both hosts.
          </span>
        </span>
      </button>

      <button
        type="button"
        class="iris-row iris-focus-ring flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left"
        data-preview-demo="diff-artifact"
        onclick={() => choose('diff-artifact')}
      >
        <svg
          viewBox="0 0 16 16"
          class="mt-0.5 h-3.5 w-3.5 shrink-0 iris-accent-ink"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
          <path d="M9.5 2.5V6H13" />
          <path d="M5.5 9.25h5M5.5 11.75h3" />
        </svg>
        <span class="min-w-0 flex-1">
          <span class="block text-xs font-medium iris-ink">Inspect a diff &amp; comment in Artifacts</span>
          <span class="mt-0.5 block text-scaled-[11px] leading-snug iris-muted">
            Open <code class="font-mono text-scaled-[10.5px]">src/theme.ts</code> diff and click any line to attach an inline review comment.
          </span>
        </span>
      </button>

      <div
        class="iris-card-subtle rounded-lg px-2.5 py-2"
        data-preview-demo-triggers
      >
        <div class="flex items-start gap-2.5">
          <svg
            viewBox="0 0 16 16"
            class="mt-0.5 h-3.5 w-3.5 shrink-0 iris-accent-ink"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.5l-3 2.5v-2.5h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" />
          </svg>
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium iris-ink">Trigger live chat events</div>
            <p class="mt-0.5 text-scaled-[11px] leading-snug iris-muted">
              Click a trigger or type these words in chat:
            </p>
            <div class="mt-2 flex flex-wrap gap-1.5">
              <button
                type="button"
                class="iris-control iris-focus-ring px-2 py-0.5 font-mono text-scaled-[11px]"
                data-preview-demo="trigger-approval"
                title="Stream a turn that asks to approve a command with a 20s countdown"
                onclick={() => choose('trigger-approval')}
              >
                approval
              </button>
              <button
                type="button"
                class="iris-control iris-focus-ring px-2 py-0.5 font-mono text-scaled-[11px]"
                data-preview-demo="trigger-fallback"
                title="Stream a reply answered by a backup model with fallback markers"
                onclick={() => choose('trigger-fallback')}
              >
                fallback
              </button>
              <button
                type="button"
                class="iris-control iris-focus-ring px-2 py-0.5 font-mono text-scaled-[11px]"
                data-preview-demo="trigger-compact"
                title="Run a 20s context compaction meter before answering"
                onclick={() => choose('trigger-compact')}
              >
                compact
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="iris-hairline-t shrink-0 p-2">
      <a
        href={releasesUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-preview-download
        class="iris-row iris-focus-ring flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 no-underline"
        onclick={() => close(false)}
      >
        <span class="min-w-0">
          <span class="block text-xs font-semibold iris-ink">Download Iris</span>
          <span class="block text-scaled-[11px] iris-muted">Desktop app · GitHub Releases</span>
        </span>
        <svg
          viewBox="0 0 16 16"
          class="h-3.5 w-3.5 shrink-0 iris-dim"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M6.5 3.5h6v6" />
          <path d="M12.5 3.5 6 10" />
          <path d="M11 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h3" />
        </svg>
      </a>
    </div>
  </div>
{/if}
