<script lang="ts">
  import { tick } from 'svelte';
  import { menuEntryNote, type ExtensionMenuEntry, type ExtensionPage } from '../browserExtensions';
  import { browserExtensionsMenu, openBrowserExtensionPage } from '../browserExtensionsIpc';
  import { browserErrorText } from '../browserPaneIpc';
  import { clampPopupPosition, moveMenuFocus, portal } from '../menuKeys';

  /**
   * The extensions menu of the Browser tab's toolbar.
   *
   * The page has no browser toolbar, so an extension's own button does not exist: its pop-up
   * cannot open by itself, and badges and side panels show nowhere. This menu stands in for
   * it. It lists every extension that is switched on and opens its pop-up page, and its
   * options page where it has one, in the pane as an ordinary page.
   *
   * The menu is a floating surface (`iris-float`), so the page steps aside while it is open.
   * The list is asked for each time the menu opens; nothing runs while it is closed.
   */
  interface Props {
    /** True until the page exists. */
    disabled?: boolean;
    /** Opens Settings on the Browser section, where extensions are added. */
    onManage?: () => void;
    /** Told when a page could not be opened, and with `null` when one was. */
    onError?: (message: string | null) => void;
  }

  let { disabled = false, onManage, onError }: Props = $props();

  const MENU_WIDTH = 264;

  let open = $state(false);
  let loading = $state(false);
  let entries = $state<ExtensionMenuEntry[]>([]);
  let loadError = $state<string | null>(null);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let position = $state({ left: 0, top: 0 });
  let maxHeight = $state(360);

  function place() {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    // Under the button, its right edge on the button's right edge, kept inside the window.
    const { x } = clampPopupPosition(
      { x: rect.right - MENU_WIDTH, y: 0 },
      { width: MENU_WIDTH, height: 0 },
      viewport,
    );
    const top = Math.round(rect.bottom + 6);
    position = { left: x, top };
    maxHeight = Math.max(120, viewport.height - top - 12);
  }

  async function show() {
    if (open || loading || disabled) return;
    loading = true;
    loadError = null;
    try {
      entries = await browserExtensionsMenu();
    } catch (err) {
      entries = [];
      loadError = browserErrorText(err, 'The extensions could not be loaded.');
    } finally {
      loading = false;
    }
    place();
    open = true;
    await tick();
    (menuEl?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])') ?? menuEl)?.focus();
  }

  function close(returnFocus: boolean) {
    if (!open) return;
    open = false;
    if (returnFocus) triggerEl?.focus();
  }

  async function openPage(entry: ExtensionMenuEntry, page: ExtensionPage) {
    close(false);
    try {
      await openBrowserExtensionPage(entry.id, page);
      onError?.(null);
    } catch (err) {
      onError?.(browserErrorText(err, 'That page of the extension could not be opened.'));
    }
  }

  function manage() {
    close(false);
    onManage?.();
  }

  function handleMenuKeydown(e: KeyboardEvent) {
    if (!menuEl) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      close(false);
    } else {
      moveMenuFocus(menuEl, e);
    }
  }

  function handleWindowPointerDown(e: PointerEvent) {
    if (!open) return;
    const target = e.target;
    if (target instanceof Node && (menuEl?.contains(target) || triggerEl?.contains(target))) return;
    close(false);
  }
</script>

<svelte:window
  onpointerdown={handleWindowPointerDown}
  onresize={() => open && place()}
  onblur={() => close(false)}
/>

<button
  bind:this={triggerEl}
  type="button"
  class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md iris-dim disabled:opacity-40 {open
    ? 'iris-control-active'
    : 'iris-wash-hover'}"
  aria-label="Extensions"
  aria-haspopup="menu"
  aria-expanded={open}
  title="Extensions"
  data-browser-action="extensions"
  disabled={disabled || loading}
  onclick={() => (open ? close(false) : void show())}
>
  <svg
    viewBox="0 0 16 16"
    class="h-3.5 w-3.5 shrink-0"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      d="M6.25 3.75a1.5 1.5 0 1 1 3 0v.5h2.5a1 1 0 0 1 1 1v2.25h.5a1.5 1.5 0 1 1 0 3h-.5v2.25a1 1 0 0 1-1 1H9.5v-.5a1.5 1.5 0 1 0-3 0v.5H4.25a1 1 0 0 1-1-1V10.5h.5a1.5 1.5 0 1 0 0-3h-.5V5.25a1 1 0 0 1 1-1h2Z"
    />
  </svg>
</button>

{#if open}
  <div
    use:portal
    bind:this={menuEl}
    class="iris-float fixed z-50 overflow-y-auto p-1 text-xs iris-text"
    style="left: {position.left}px; top: {position.top}px; width: {MENU_WIDTH}px; max-height: {maxHeight}px;"
    role="menu"
    aria-label="Extensions"
    tabindex="-1"
    data-browser-extensions-menu
    onkeydown={handleMenuKeydown}
  >
    {#if loadError}
      <p class="px-2 py-1.5 leading-snug iris-dim" role="alert">{loadError}</p>
    {:else if entries.length === 0}
      <p class="px-2 py-1.5 leading-snug iris-dim" data-browser-extensions-menu-empty>
        No extension is switched on. Add your own in Settings → Browser.
      </p>
    {/if}

    {#each entries as entry, index (entry.id)}
      {@const note = menuEntryNote(entry)}
      {#if index > 0}
        <div class="iris-hairline-t my-1" role="separator"></div>
      {/if}
      <div role="group" aria-label={entry.name} data-browser-extensions-menu-entry={entry.id}>
        {#if entry.loaded && entry.hasPopup}
          <button
            type="button"
            role="menuitem"
            class="iris-menu-item"
            title="Open the pop-up of {entry.name} as a page"
            data-browser-extension-page="popup"
            onclick={() => void openPage(entry, 'popup')}
          >
            <span class="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
            <span class="shrink-0 pl-3 text-[10.5px] iris-dim">Pop-up</span>
          </button>
        {:else}
          <div class="truncate px-2 pb-0.5 pt-1 font-medium iris-muted">{entry.name}</div>
        {/if}
        {#if entry.loaded && entry.hasOptions}
          <button
            type="button"
            role="menuitem"
            class="iris-menu-item"
            title="Open the options page of {entry.name}"
            data-browser-extension-page="options"
            onclick={() => void openPage(entry, 'options')}
          >
            <span class="min-w-0 flex-1 truncate pl-3 iris-muted">Options</span>
          </button>
        {/if}
        {#if note}
          <p class="px-2 pb-1 text-[10.5px] leading-snug iris-dim" data-browser-extensions-menu-note>{note}</p>
        {/if}
      </div>
    {/each}

    {#if onManage}
      <div class="iris-hairline-t my-1" role="separator"></div>
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        data-browser-extensions-manage
        onclick={manage}
      >
        <span class="min-w-0 flex-1 truncate">Manage extensions…</span>
      </button>
    {/if}
  </div>
{/if}
