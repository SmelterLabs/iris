<script lang="ts">
  /**
   * Renders the dialog requested through `confirmDialog()`. Mounted once in `App.svelte`;
   * nothing else should mount it.
   */
  import { confirmDialogState, settleConfirmDialog } from '../confirmDialog.svelte';

  let dialogEl = $state<HTMLDivElement | null>(null);
  const pending = $derived(confirmDialogState.current);

  function buttons(): HTMLButtonElement[] {
    return dialogEl ? [...dialogEl.querySelectorAll<HTMLButtonElement>('button')] : [];
  }

  /** Cancel for a destructive action, so Enter cannot delete by accident. */
  function focusInitial() {
    const selector = pending?.options.destructive ? '[data-confirm-cancel]' : '[data-confirm-accept]';
    dialogEl?.querySelector<HTMLButtonElement>(selector)?.focus();
  }

  function handleKeydown(e: KeyboardEvent) {
    // Nothing under the dialog reacts to keys while it is open (app shortcuts, the
    // dialog or Settings view behind it).
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      settleConfirmDialog(false);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const items = buttons();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = e.shiftKey ? -1 : 1;
      const next = current < 0 ? 0 : (current + step + items.length) % items.length;
      items[next].focus();
    }
  }

  /** Focus that lands outside the dialog (by any route) is brought back. */
  function handleFocusIn(e: FocusEvent) {
    if (dialogEl && e.target instanceof Node && !dialogEl.contains(e.target)) focusInitial();
  }

  $effect(() => {
    if (!pending || !dialogEl) return;
    focusInitial();
    // Capture phase on the window: ahead of every other key handler in the app.
    window.addEventListener('keydown', handleKeydown, true);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      window.removeEventListener('keydown', handleKeydown, true);
      document.removeEventListener('focusin', handleFocusIn);
    };
  });
</script>

{#if pending}
  {@const options = pending.options}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop iris-confirm-backdrop fixed inset-0 z-[70] flex items-center justify-center p-4"
    data-confirm-backdrop
    onclick={(e) => {
      if (e.target === e.currentTarget) settleConfirmDialog(false);
    }}
  >
    <div
      bind:this={dialogEl}
      class="iris-float iris-confirm-dialog flex max-h-full w-full max-w-sm flex-col p-5"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="iris-confirm-title"
      aria-describedby="iris-confirm-body"
    >
      <h2 id="iris-confirm-title" class="text-sm font-semibold iris-ink">{options.title}</h2>
      <div
        id="iris-confirm-body"
        class="iris-confirm-body mt-2 min-h-0 space-y-1.5 overflow-y-auto text-xs leading-relaxed"
      >
        <p class="iris-text">{options.message}</p>
        {#if options.detail}
          <p class="iris-muted">{options.detail}</p>
        {/if}
      </div>
      <div class="mt-5 flex shrink-0 items-center justify-end gap-2">
        <button
          type="button"
          data-confirm-cancel
          class="iris-control px-3 py-1.5 text-xs"
          onclick={() => settleConfirmDialog(false)}
        >
          {options.cancelLabel ?? 'Cancel'}
        </button>
        <button
          type="button"
          data-confirm-accept
          class="px-3.5 py-1.5 text-xs font-medium {options.destructive
            ? 'iris-btn-danger'
            : 'iris-btn-primary'}"
          onclick={() => settleConfirmDialog(true)}
        >
          {options.confirmLabel}
        </button>
      </div>
    </div>
  </div>
{/if}
