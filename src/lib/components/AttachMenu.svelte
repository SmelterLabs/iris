<script lang="ts">
  import { tick } from 'svelte';
  import type { AttachActionId, AttachMenuEntry, RecentFile } from '../attachments';
  import { clampPopupPosition, moveMenuFocus, portal } from '../menuKeys';
  import { matchesShortcut } from '../shortcuts';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    open?: boolean;
    entries: AttachMenuEntry[];
    /** Files attached lately, newest first. */
    recents?: RecentFile[];
    disabled?: boolean;
    /** Shown as the tooltip of the button, with the keys that open the menu. */
    shortcutLabel?: string;
    /** Where focus goes when the menu closes without an action taking it elsewhere. */
    focusOnClose?: () => HTMLElement | null;
    onAction: (id: AttachActionId) => void;
    onRecent?: (file: RecentFile) => void;
  }

  let {
    open = $bindable(false),
    entries,
    recents = [],
    disabled = false,
    shortcutLabel = '',
    focusOnClose,
    onAction,
    onRecent,
  }: Props = $props();

  const MENU_WIDTH = 288;

  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let position = $state({ left: 0, bottom: 0 });
  let maxHeight = $state(420);

  function place() {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const { x } = clampPopupPosition({ x: rect.left, y: 0 }, { width: MENU_WIDTH, height: 0 }, viewport);
    // The menu grows upward from just above the composer, so it never covers what is being typed.
    const top = (triggerEl.closest('[data-composer]') ?? triggerEl).getBoundingClientRect().top;
    position = { left: x, bottom: Math.round(viewport.height - top + 6) };
    maxHeight = Math.max(160, Math.round(top - 14));
  }

  // Opened from outside (the keyboard shortcut): place the menu and focus its first entry.
  $effect(() => {
    if (!open) return;
    place();
    void tick().then(() => {
      menuEl?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    });
  });

  function close(returnFocus: boolean) {
    if (!open) return;
    open = false;
    if (returnFocus) (focusOnClose?.() ?? triggerEl)?.focus();
  }

  function run(action: () => void) {
    open = false;
    action();
  }

  function handleMenuKeydown(e: KeyboardEvent) {
    if (!menuEl) return;
    if (matchesShortcut(e, 'attachMenu.close')) {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === 'Tab') {
      close(false);
      return;
    }
    if (
      matchesShortcut(e, 'attachMenu.next') ||
      matchesShortcut(e, 'attachMenu.previous') ||
      e.key === 'Home' ||
      e.key === 'End'
    ) {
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
  class="{open
    ? 'iris-control-active'
    : 'iris-control'} inline-flex shrink-0 items-center justify-center px-2 py-1 text-scaled-[11px] disabled:opacity-45 compact:px-3 compact:py-2 compact:text-scaled-[12.5px]"
  aria-label="Attach"
  aria-haspopup="menu"
  aria-expanded={open}
  title={shortcutLabel ? `Attach (${shortcutLabel})` : 'Attach'}
  aria-keyshortcuts={shortcutLabel ? shortcutLabel.replace(/Ctrl/g, 'Control') : undefined}
  data-attach-trigger
  {disabled}
  onclick={() => (open ? close(false) : (open = true))}
>
  <!-- The zero-width character gives the button the same line height as its text neighbours. -->
  <span aria-hidden="true">&#8203;</span>
  <SidebarIcon name="plus" size={13} />
</button>

{#if open}
  <div
    use:portal
    bind:this={menuEl}
    class="iris-float fixed z-50 overflow-y-auto p-1 text-xs iris-text"
    style="left: {position.left}px; bottom: {position.bottom}px; width: {MENU_WIDTH}px; max-height: {maxHeight}px;"
    role="menu"
    aria-label="Attach"
    tabindex="-1"
    data-attach-menu
    onkeydown={handleMenuKeydown}
  >
    {#each entries as entry (entry.id)}
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item disabled:opacity-45"
        data-attach-action={entry.id}
        disabled={entry.disabled}
        title={entry.reason ?? undefined}
        onclick={() => run(() => onAction(entry.id))}
      >
        <SidebarIcon name={entry.icon} size={14} class="iris-dim" />
        <span class="min-w-0 flex-1 truncate">{entry.label}</span>
        {#if entry.disabled && entry.reason}
          <span class="sr-only">{entry.reason}</span>
        {/if}
        {#if entry.hint}
          <kbd class="ml-auto shrink-0 compact:hidden pl-3 font-sans text-scaled-[10.5px] iris-dim">{entry.hint}</kbd>
        {/if}
      </button>
    {/each}

    {#if recents.length > 0 && onRecent}
      <div class="iris-hairline-t my-1" role="separator"></div>
      <div class="px-2 pb-0.5 pt-1 text-scaled-[10px] font-medium iris-dim">Recent files</div>
      {#each recents as file (file.path)}
        <button
          type="button"
          role="menuitem"
          class="iris-menu-item"
          data-attach-recent
          title={file.path}
          onclick={() => run(() => onRecent(file))}
        >
          <SidebarIcon name="clock" size={14} class="iris-dim" />
          <span class="min-w-0 flex-1 truncate">{file.name}</span>
        </button>
      {/each}
    {/if}

    <div class="iris-hairline-t my-1 compact:hidden" role="separator"></div>
    <div class="px-2 pb-1 pt-0.5 text-scaled-[10.5px] leading-snug iris-dim compact:hidden">
      Drop files anywhere on the chat, or paste them into the message. In the message, type / for
      skills and commands, @ for models and files.
    </div>
  </div>
{/if}
