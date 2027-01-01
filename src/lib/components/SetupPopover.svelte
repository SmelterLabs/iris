<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';
  import { portal } from '../menuKeys';
  import { computePopoverPlacement, type PopoverPlacement, type PopoverSide } from '../modelPicker';
  import { matchesShortcut } from '../shortcuts';

  /**
   * The popover of the agent and folder controls beside the composer. It is placed, layered
   * and dismissed like the model picker's popover, so the three controls of that row behave
   * as one set: rendered under `<body>`, anchored to its trigger, closed by Esc (without the
   * key reaching anything underneath) or by a press outside, rows walked with the arrow keys.
   */
  interface Props {
    open: boolean;
    /** The trigger the popover is anchored to. */
    anchor: HTMLElement | null;
    prefer?: PopoverSide;
    title: string;
    /** One line under the title. */
    note?: string | null;
    /** Widest the popover gets, in pixels. */
    maxWidth?: number;
    /** `restoreFocus` is true when the popover was dismissed from the keyboard or by a pick. */
    onClose: (restoreFocus: boolean) => void;
    children: Snippet;
    /** Stays in view under the scrolling rows, however long the list is. */
    footer?: Snippet;
  }

  let {
    open,
    anchor,
    prefer = 'above',
    title,
    note = null,
    maxWidth = 448,
    onClose,
    children,
    footer,
  }: Props = $props();

  let panelEl = $state<HTMLDivElement | null>(null);
  let placement = $state<PopoverPlacement>(
    computePopoverPlacement(null, { width: 1024, height: 768 }, 'above'),
  );

  function reposition() {
    placement = computePopoverPlacement(
      anchor?.getBoundingClientRect() ?? null,
      { width: window.innerWidth, height: window.innerHeight },
      prefer,
    );
  }

  // Focus starts on the row that is chosen now, so Enter keeps it and the arrows move from it.
  $effect(() => {
    if (!open) return;
    untrack(reposition);
    void tick().then(() => {
      const start =
        panelEl?.querySelector<HTMLElement>('[data-nav][data-current="true"]:not(:disabled)') ??
        panelEl?.querySelector<HTMLElement>('[data-nav]:not(:disabled)');
      (start ?? panelEl)?.focus();
    });
  });

  $effect(() => {
    if (!open) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelEl?.contains(target) || anchor?.contains(target)) return;
      onClose(false);
    };
    const handleKeydown = (e: KeyboardEvent) => {
      if (matchesShortcut(e, 'sessionSetup.close')) {
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
      }
    };
    const handleScroll = (e: Event) => {
      if (panelEl?.contains(e.target as Node | null)) return;
      reposition();
    };

    // Captured on the window, so Esc closes only this popover.
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeydown, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  });

  /** Arrow keys walk the rows in visual order; text fields keep their own arrow keys. */
  function handlePanelKeydown(e: KeyboardEvent) {
    const down = matchesShortcut(e, 'sessionSetup.next');
    if (!down && !matchesShortcut(e, 'sessionSetup.previous')) return;
    if (!panelEl || e.target instanceof HTMLInputElement) return;
    const stops = Array.from(panelEl.querySelectorAll<HTMLElement>('[data-nav]:not(:disabled)'));
    if (stops.length === 0) return;
    const idx = stops.indexOf(document.activeElement as HTMLElement);
    const nextIdx = down ? Math.min(stops.length - 1, idx + 1) : idx <= 0 ? 0 : idx - 1;
    e.preventDefault();
    stops[nextIdx].focus();
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={panelEl}
    role="dialog"
    aria-label={title}
    tabindex="-1"
    use:portal
    data-side={placement.side}
    data-setup-popover
    class="iris-float fixed z-[60] flex flex-col overflow-hidden text-xs iris-text focus:outline-none"
    style="left: {placement.left}px; {placement.top === null
      ? `bottom: ${placement.bottom}px`
      : `top: ${placement.top}px`}; width: {Math.min(placement.width, maxWidth)}px; max-height: {placement.maxHeight}px;"
    onkeydown={handlePanelKeydown}
  >
    <div class="iris-hairline-b flex shrink-0 items-start justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <h3 class="text-xs font-semibold iris-ink">{title}</h3>
        {#if note}
          <p class="text-scaled-[11px] leading-snug iris-dim">{note}</p>
        {/if}
      </div>
      <button
        type="button"
        class="iris-wash-hover shrink-0 rounded px-1.5 py-0.5 text-sm iris-dim"
        onclick={() => onClose(true)}
        aria-label="Close"
        title="Close (Esc)"
      >
        ×
      </button>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto p-1.5" data-setup-rows>
      {@render children()}
    </div>
    {#if footer}
      <div class="iris-hairline-t max-h-[60%] shrink-0 overflow-y-auto px-3 pb-2 pt-1" data-setup-footer>
        {@render footer()}
      </div>
    {/if}
  </div>
{/if}
