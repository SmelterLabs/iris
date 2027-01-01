<script lang="ts">
  import { tick } from 'svelte';
  import { checkPageUrl } from '../attachments';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    open: boolean;
    onClose: () => void;
    /** Called with a checked `http(s)` address. */
    onAttach: (url: string) => void;
    /** Where focus goes on cancel when what had it before the dialog is gone (a closed menu entry). */
    focusOnClose?: () => HTMLElement | null;
  }

  let { open, onClose, onAttach, focusOnClose }: Props = $props();

  let value = $state('');
  let error = $state<string | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);

  let returnFocusTo: HTMLElement | null = null;
  /** True from opening until the dialog closes without attaching. */
  let cancelled = false;

  $effect(() => {
    if (!open) {
      if (cancelled) (returnFocusTo?.isConnected ? returnFocusTo : focusOnClose?.())?.focus();
      cancelled = false;
      returnFocusTo = null;
      return;
    }
    cancelled = true;
    const active = document.activeElement;
    returnFocusTo = active instanceof HTMLElement && active !== document.body ? active : null;
    value = '';
    error = null;
    void tick().then(() => inputEl?.focus());
  });

  function submit() {
    const checked = checkPageUrl(value);
    if ('error' in checked) {
      error = checked.error;
      inputEl?.focus();
      return;
    }
    // Attaching moves focus to the composer; only a cancel goes back to where it was.
    cancelled = false;
    onClose();
    onAttach(checked.url);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Enter' && e.target === inputEl) {
      e.preventDefault();
      submit();
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    data-attach-url-dialog
    onclick={onClose}
    onkeydown={handleKeydown}
  >
    <div
      class="iris-float flex w-full max-w-md flex-col p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="attach-url-title"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-2 flex items-start justify-between gap-3">
        <div>
          <h2 id="attach-url-title" class="text-sm font-semibold iris-ink">Attach a web page</h2>
          <p class="text-scaled-[11px] iris-dim">
            The agent's gateway reads the page and gives its text to the agent with your message.
          </p>
        </div>
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring grid size-6 shrink-0 place-items-center rounded iris-dim"
          aria-label="Close"
          title="Close (Esc)"
          onclick={onClose}
        >
          <SidebarIcon name="close" size={12} />
        </button>
      </div>

      <label class="iris-input flex items-center gap-2 px-2.5 py-1.5">
        <SidebarIcon name="link" size={13} class="iris-dim" />
        <span class="sr-only">Web page address</span>
        <input
          bind:this={inputEl}
          bind:value
          type="text"
          inputmode="url"
          class="min-w-0 flex-1 bg-transparent text-xs iris-ink placeholder:opacity-55 focus:outline-none"
          placeholder="https://example.com/page"
          autocomplete="off"
          spellcheck="false"
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={error ? 'attach-url-error' : undefined}
          oninput={() => (error = null)}
        />
      </label>
      {#if error}
        <div id="attach-url-error" class="iris-tint-err mt-2 rounded-lg px-3 py-1.5 text-scaled-[11px]" role="alert">{error}</div>
      {/if}

      <div class="mt-3 flex items-center justify-end gap-2">
        <button type="button" class="iris-control px-3 py-1 text-xs" onclick={onClose}>Cancel</button>
        <button type="button" class="iris-btn-primary px-3 py-1 text-xs" data-attach-url-submit onclick={submit}>
          Attach
        </button>
      </div>
    </div>
  </div>
{/if}
