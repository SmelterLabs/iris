<script lang="ts">
  /**
   * The one right-click menu of the window. It renders whatever `contextMenu.svelte.ts` has
   * open: placement inside the window, keyboard, and closing. It knows nothing about the
   * areas that supply the items.
   */
  import { tick } from 'svelte';
  import {
    closeContextMenu,
    contextMenuState,
    isSeparator,
    type MenuItem,
    type MenuSeparator,
  } from '../contextMenu.svelte';
  import { clampPopupPosition } from '../menuKeys';
  import SidebarIcon from './SidebarIcon.svelte';

  const open = $derived(contextMenuState.open);

  let menuEl = $state<HTMLDivElement | null>(null);
  let subEl = $state<HTMLDivElement | null>(null);
  let position = $state<{ x: number; y: number } | null>(null);
  /** Index (in `open.items`) of the highlighted row, and of the one whose submenu is open. */
  let active = $state(-1);
  let subOf = $state(-1);
  let subActive = $state(-1);
  let subPosition = $state<{ x: number; y: number } | null>(null);
  let typed = '';
  let typedAt = 0;

  const subItems = $derived.by(() => {
    const parent = open && subOf >= 0 ? open.items[subOf] : null;
    return parent && !isSeparator(parent) ? (parent.submenu as Array<MenuItem | MenuSeparator> | undefined) ?? [] : [];
  });
  const hasIcons = (items: Array<MenuItem | MenuSeparator>) =>
    items.some((entry) => !isSeparator(entry) && entry.icon);

  const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

  /** At the pointer; on the other side of it when the window's edge is in the way. */
  function place(at: { x: number; y: number }, size: { width: number; height: number }) {
    const view = viewport();
    const x = at.x + size.width + 8 > view.width && at.x - size.width >= 8 ? at.x - size.width : at.x;
    const y = at.y + size.height + 8 > view.height && at.y - size.height >= 8 ? at.y - size.height : at.y;
    return clampPopupPosition({ x, y }, size, view);
  }

  function enabledIndexes(items: Array<MenuItem | MenuSeparator>): number[] {
    return items.flatMap((entry, index) => (isSeparator(entry) || entry.disabled ? [] : [index]));
  }

  function rowEl(root: HTMLElement | null, index: number): HTMLElement | null {
    return root?.querySelector<HTMLElement>(`:scope > [data-index="${index}"]`) ?? null;
  }

  /** Highlight a row; unless the focus stays in a text field, the row takes it. */
  function highlight(level: 'main' | 'sub', index: number) {
    if (level === 'main') active = index;
    else subActive = index;
    if (open?.keepFocus) return;
    rowEl(level === 'main' ? menuEl : subEl, index)?.focus({ preventScroll: true });
  }

  function closeSub(focusParent: boolean) {
    const parent = subOf;
    subOf = -1;
    subActive = -1;
    subPosition = null;
    if (focusParent && parent >= 0) highlight('main', parent);
  }

  async function openSub(index: number, focusFirst: boolean) {
    if (subOf !== index) {
      subOf = index;
      subActive = -1;
      subPosition = null;
    }
    active = index;
    await tick();
    if (!subEl || !menuEl || subOf !== index) return;
    const row = rowEl(menuEl, index)?.getBoundingClientRect();
    const size = subEl.getBoundingClientRect();
    if (row) {
      const view = viewport();
      const right = row.right - 2;
      const x = right + size.width + 8 > view.width && row.left - size.width >= 8 ? row.left - size.width + 2 : right;
      subPosition = clampPopupPosition({ x, y: row.top - 4 }, size, view);
    }
    // Hidden until placed, and a hidden row cannot take the focus.
    await tick();
    if (subOf !== index) return;
    if (focusFirst) {
      const first = enabledIndexes(subItems)[0];
      if (first !== undefined) highlight('sub', first);
    }
  }

  function choose(entry: MenuItem, index: number, level: 'main' | 'sub') {
    if (entry.disabled) return;
    if (entry.submenu && level === 'main') {
      void openSub(index, true);
      return;
    }
    closeContextMenu({ restoreFocus: true });
    try {
      const result = entry.run?.();
      if (result instanceof Promise) result.catch((err) => console.error(`Menu action "${entry.id}" failed`, err));
    } catch (err) {
      console.error(`Menu action "${entry.id}" failed`, err);
    }
  }

  function move(level: 'main' | 'sub', key: string) {
    const items = level === 'main' ? (open?.items ?? []) : subItems;
    const enabled = enabledIndexes(items);
    if (enabled.length === 0) return;
    const current = enabled.indexOf(level === 'main' ? active : subActive);
    let next: number;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = enabled.length - 1;
    else if (key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % enabled.length;
    else next = current <= 0 ? enabled.length - 1 : current - 1;
    if (level === 'main' && subOf >= 0) closeSub(false);
    highlight(level, enabled[next]);
  }

  /** A typed letter moves to the next row that starts with what was typed. */
  function typeAhead(level: 'main' | 'sub', char: string) {
    const now = Date.now();
    typed = now - typedAt > 600 ? char : typed + char;
    typedAt = now;
    const items = level === 'main' ? (open?.items ?? []) : subItems;
    const enabled = enabledIndexes(items);
    const from = enabled.indexOf(level === 'main' ? active : subActive);
    const order = [...enabled.slice(from + 1), ...enabled.slice(0, from + 1)];
    const match = order.find((index) =>
      (items[index] as MenuItem).label.toLowerCase().startsWith(typed.toLowerCase()),
    );
    if (match !== undefined) highlight(level, match);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!open) return;
    // The page was replaced under the menu: there is nothing left to operate.
    if (!menuEl?.isConnected) return closeContextMenu();
    // The focus was moved somewhere else while the menu was open: the key is not the menu's.
    const target = event.target;
    const ours =
      !(target instanceof Element) ||
      target === document.body ||
      target === document.documentElement ||
      menuEl.contains(target) ||
      Boolean(subEl?.contains(target)) ||
      target === open.opener;
    if (!ours) return closeContextMenu();
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    // While the menu is open the keyboard belongs to it.
    event.preventDefault();
    event.stopPropagation();
    const level: 'main' | 'sub' = subOf >= 0 && subActive >= 0 ? 'sub' : 'main';
    const items = level === 'main' ? open.items : subItems;
    const index = level === 'main' ? active : subActive;
    const entry = index >= 0 ? items[index] : null;

    switch (event.key) {
      case 'Escape':
        if (subOf >= 0) closeSub(true);
        else closeContextMenu({ restoreFocus: true });
        return;
      case 'Tab':
        closeContextMenu({ restoreFocus: true });
        return;
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End':
        move(level, event.key);
        return;
      case 'ArrowRight':
        if (level === 'main' && entry && !isSeparator(entry) && entry.submenu) void openSub(index, true);
        return;
      case 'ArrowLeft':
        if (subOf >= 0) closeSub(true);
        return;
      case 'Enter':
      case ' ':
        if (entry && !isSeparator(entry)) choose(entry, index, level);
        return;
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          typeAhead(level, event.key);
        }
    }
  }

  // A new menu: place it, then give it the keyboard.
  $effect(() => {
    const current = open;
    active = -1;
    subOf = -1;
    subActive = -1;
    subPosition = null;
    position = null;
    if (!current) return;
    void tick().then(async () => {
      if (!menuEl || contextMenuState.open !== current) return;
      position = place(current, menuEl.getBoundingClientRect());
      // Hidden until placed, and a hidden menu cannot take the focus.
      await tick();
      if (!menuEl || contextMenuState.open !== current) return;
      if (current.viaKeyboard) {
        const first = enabledIndexes(current.items)[0];
        if (first !== undefined) highlight('main', first);
      } else if (!current.keepFocus) {
        menuEl.focus({ preventScroll: true });
      }
    });
  });

  // Whatever happens outside the menu closes it.
  $effect(() => {
    if (!open) return;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const outside = (event: Event) =>
      !(event.target instanceof Node && (menuEl?.contains(event.target) || subEl?.contains(event.target)));
    window.addEventListener('keydown', handleKeydown, options);
    window.addEventListener('pointerdown', (event) => outside(event) && closeContextMenu(), options);
    window.addEventListener('wheel', (event) => outside(event) && closeContextMenu(), { ...options, passive: true });
    window.addEventListener('scroll', (event) => outside(event) && closeContextMenu(), options);
    window.addEventListener('resize', () => closeContextMenu(), { signal: controller.signal });
    window.addEventListener('blur', () => closeContextMenu(), { signal: controller.signal });
    return () => controller.abort();
  });
</script>

{#snippet rows(items: Array<MenuItem | MenuSeparator>, level: 'main' | 'sub', current: number)}
  {@const icons = hasIcons(items)}
  {#each items as entry, index (index)}
    {#if isSeparator(entry)}
      <div class="iris-hairline-t mx-1 my-1" role="separator"></div>
    {:else}
      <button
        type="button"
        role="menuitem"
        tabindex="-1"
        class="iris-menu-item iris-context-item"
        class:iris-context-danger={entry.destructive}
        data-index={index}
        data-item={entry.id}
        data-active={current === index || (level === 'main' && subOf === index) ? '' : undefined}
        disabled={entry.disabled}
        title={entry.title}
        aria-haspopup={entry.submenu ? 'menu' : undefined}
        aria-expanded={entry.submenu ? subOf === index : undefined}
        onpointerenter={() => {
          if (entry.disabled) return;
          if (level === 'main') {
            active = index;
            if (entry.submenu) void openSub(index, false);
            else if (subOf >= 0) closeSub(false);
          } else subActive = index;
        }}
        onclick={() => choose(entry, index, level)}
      >
        {#if icons}
          <i class="iris-context-icon" aria-hidden="true">
            {#if entry.icon}<SidebarIcon name={entry.icon} size={13} />{/if}
          </i>
        {/if}
        <span class="min-w-0 flex-1 truncate">{entry.label}</span>
        {#if entry.shortcut}
          <span class="iris-context-shortcut">{entry.shortcut}</span>
        {/if}
        {#if entry.submenu}
          <i class="iris-context-icon" aria-hidden="true"><SidebarIcon name="chevron" size={11} /></i>
        {/if}
      </button>
    {/if}
  {/each}
{/snippet}

{#if open}
  <!-- Pressing a row must not take the focus (and the selection) from a text field. -->
  <div
    bind:this={menuEl}
    class="iris-float iris-context-menu fixed z-[300] p-1 text-xs"
    style:left="{(position ?? open).x}px"
    style:top="{(position ?? open).y}px"
    style:visibility={position ? 'visible' : 'hidden'}
    role="menu"
    aria-label={open.label}
    tabindex="-1"
    data-context-menu
    onmousedown={(event) => event.preventDefault()}
    onpointerleave={() => {
      if (subOf < 0) active = -1;
    }}
  >
    {@render rows(open.items, 'main', active)}
  </div>
  {#if subOf >= 0}
    {@const parent = open.items[subOf]}
    <div
      bind:this={subEl}
      class="iris-float iris-context-menu fixed z-[301] p-1 text-xs"
      style:left="{(subPosition ?? open).x}px"
      style:top="{(subPosition ?? open).y}px"
      style:visibility={subPosition ? 'visible' : 'hidden'}
      role="menu"
      aria-label={isSeparator(parent) ? undefined : parent.label}
      tabindex="-1"
      data-context-menu
      data-context-submenu
      onmousedown={(event) => event.preventDefault()}
    >
      {@render rows(subItems, 'sub', subActive)}
    </div>
  {/if}
{/if}
