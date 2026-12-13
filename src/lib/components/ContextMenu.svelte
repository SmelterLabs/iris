<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { isTauriRuntime } from '../attachmentsIpc';
  import { buildContextMenu, type ContextMenuItem } from '../contextMenu';
  import { moveMenuFocus, pointerPopupPosition, portal } from '../menuKeys';

  /**
   * The right-click menu of the main window: one instance, one `contextmenu` listener.
   *
   * It replaces the webview's stock menu everywhere in the window's own document. What it
   * offers comes from `buildContextMenu`; where that has nothing, no menu is shown. A view
   * that opens a menu of its own (session rows, file rows) cancels the event first and is
   * left alone. Pages in the Browser tab and in sandbox frames are separate documents and
   * keep their own menus.
   */
  interface Props {
    /** Off in the web client, where the browser's own menu stays. */
    enabled?: boolean;
    /** Development builds: Shift+right-click keeps the stock menu, for its Inspect entry. */
    inspectorBypass?: boolean;
  }

  let { enabled = isTauriRuntime(), inspectorBypass = import.meta.env.DEV }: Props = $props();

  let menu = $state<HTMLDivElement>();
  let open = $state<{ groups: ContextMenuItem[][]; x: number; y: number } | null>(null);
  let returnFocus: HTMLElement | null = null;

  function close(restoreFocus = false) {
    if (!open) return;
    open = null;
    if (restoreFocus) returnFocus?.focus({ preventScroll: true });
    returnFocus = null;
  }

  function choose(item: ContextMenuItem) {
    close(true);
    void item.run();
  }

  async function handleContextMenu(event: MouseEvent) {
    if (inspectorBypass && event.shiftKey) return close();
    // A view with a menu of its own has already taken this click.
    if (event.defaultPrevented) return close();
    event.preventDefault();
    const node = event.target as Node | null;
    const target = node instanceof Element ? node : (node?.parentElement ?? null);
    if (target && menu?.contains(target)) return;
    const groups = target ? buildContextMenu(target) : [];
    if (!target || groups.length === 0) return close();

    const viaPointer = event.button === 2;
    const box = target.getBoundingClientRect();
    const at = event.clientX || event.clientY
      ? { x: event.clientX, y: event.clientY }
      : { x: box.left, y: box.bottom };
    const active = document.activeElement;
    if (!open) returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
    open = { groups, ...at };
    await tick();
    if (!menu || !open) return;
    // offsetWidth, not the bounding box: the opening animation scales the box.
    Object.assign(open, pointerPopupPosition(at, { width: menu.offsetWidth, height: menu.offsetHeight }, {
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    // Opened with the mouse, the focus stays where it was, so a field keeps showing its
    // selection; the arrow keys move it into the menu.
    if (!viaPointer) menu.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus({ preventScroll: true });
  }

  /** Keys while the menu is open, wherever the focus is. */
  function handleKeydown(event: KeyboardEvent) {
    if (!menu) return;
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (moveMenuFocus(menu, event)) {
      event.stopPropagation();
    } else if (!menu.contains(event.target as Node) && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) {
      // Typing or a shortcut goes to the field as usual, and the menu gets out of the way.
      close();
    }
  }

  onMount(() => {
    if (!enabled) return;
    document.addEventListener('contextmenu', handleContextMenu);
    return () => document.removeEventListener('contextmenu', handleContextMenu);
  });

  // Listeners that dismiss the menu exist only while it is open.
  $effect(() => {
    if (!open) return;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const outside = (event: Event) => {
      if (!menu?.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', outside, options);
    document.addEventListener('keydown', handleKeydown, options);
    // Scrolling by hand closes it (a scrollbar drag is a press outside). The transcript
    // scrolling by itself while a reply streams does not.
    document.addEventListener('wheel', outside, { ...options, passive: true });
    document.addEventListener('touchmove', outside, { ...options, passive: true });
    window.addEventListener('blur', () => close(), { signal: controller.signal });
    window.addEventListener('resize', () => close(), { signal: controller.signal });
    return () => controller.abort();
  });
</script>

{#if open}
  <div
    use:portal
    bind:this={menu}
    class="iris-float iris-context-menu fixed z-[100] max-h-[calc(100vh-16px)] max-w-[calc(100vw-16px)] min-w-44 overflow-y-auto p-1 text-xs"
    style:left="{open.x}px"
    style:top="{open.y}px"
    role="menu"
    aria-label="Context menu"
    tabindex="-1"
    data-context-menu
  >
    {#each open.groups as group, index}
      {#if index > 0}
        <div class="iris-menu-separator" role="separator"></div>
      {/if}
      {#each group as item (item.id)}
        <button
          type="button"
          role="menuitem"
          class="iris-menu-item justify-between"
          disabled={item.disabled}
          title={item.title}
          data-menu-item={item.id}
          onclick={() => choose(item)}
        >
          <span class="truncate">{item.label}</span>
          {#if item.shortcut}
            <span class="iris-menu-shortcut">{item.shortcut}</span>
          {/if}
        </button>
      {/each}
    {/each}
  </div>
{/if}
