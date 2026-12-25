/**
 * The Iris right-click menu: one menu for the whole window.
 *
 * An area of the interface says what a right-click on it offers, in one of two ways:
 *
 * - `registerMenuArea({ id, selector, items })` for anything a CSS selector can name
 *   (links, code blocks, editable fields);
 * - `use:menuTarget={{ items }}` on an element whose items depend on the data it shows
 *   (a session row, a chat message).
 *
 * `installContextMenu()` adds the one listener that answers every right-click (and
 * Shift+F10 / the context-menu key). It walks from the element under the pointer towards the
 * root, asks each matching source for its items and shows them in the one menu that
 * `ContextMenuHost.svelte` renders. A place with nothing to offer shows no menu at all, and
 * in the desktop app the webview's own menu never appears.
 *
 * `openContextMenu()` shows the same menu from a button (a row's "actions" button), and
 * `openMenuOf()` shows from a button exactly what a right-click on an element offers.
 *
 * On a touch screen a long press is the right-click. Chrome on Android reports it as one;
 * Safari on iOS reports nothing, so the press is timed here. Text that can be selected is
 * left to the phone: holding it selects.
 */
import { mount, unmount } from 'svelte';
import ContextMenuHost from './components/ContextMenuHost.svelte';
import type { SidebarIconName } from './components/SidebarIcon.svelte';
import { isTauriRuntime } from './transport';

export interface MenuItem {
  /** Stable name of the action, unique within its menu. */
  id: string;
  label: string;
  icon?: SidebarIconName;
  /** Keyboard shortcut shown at the right edge; the menu does not bind it. */
  shortcut?: string;
  /** Tooltip, for example why the item is disabled. A disabled item is described by it. */
  title?: string;
  /**
   * Shown dimmed and never run. The row stays reachable with the arrow keys and is announced
   * as unavailable together with its `title`, so the reason is not for the pointer alone.
   */
  disabled?: boolean;
  /** Placed last, under a separator, in the destructive colour. */
  destructive?: boolean;
  run?: () => void | Promise<void>;
  /** One level of nested items. */
  submenu?: MenuEntry[];
}

export interface MenuSeparator {
  separator: true;
}

/** Falsy entries are skipped, so a list can be written with `condition && item`. */
export type MenuEntry = MenuItem | MenuSeparator | null | undefined | false;

export interface MenuContext {
  /** The element that was right-clicked (or had the focus, from the keyboard). */
  target: Element;
  /** The element this source matched: `target` or one of its ancestors. */
  element: Element;
  x: number;
  y: number;
  viaKeyboard: boolean;
  /** A button of the interface asked for the menu, so `desktopOnly` does not hide it. */
  asked: boolean;
  /** Selected page text that touches `target`; empty when there is none. */
  selection: string;
  /** True in the desktop app, false in the browser client. */
  desktop: boolean;
}

export interface MenuSource {
  /** Accessible name of the menu when this source comes first. */
  label?: string;
  /** When this source yields items, sources further out are not asked. */
  exclusive?: boolean;
  /** Leave the browser's own menu in place in the browser client. */
  desktopOnly?: boolean;
  items: (context: MenuContext) => MenuEntry[] | null | undefined | false;
}

export interface MenuArea extends MenuSource {
  id: string;
  /** Elements this area answers for. */
  selector: string;
  /** Order among sources on the same element; higher comes first. Default 0. */
  priority?: number;
}

export interface OpenMenu {
  id: number;
  x: number;
  y: number;
  label: string;
  /** Show `label` above the items: the menu asks something. */
  heading: boolean;
  items: Array<MenuItem | MenuSeparator>;
  viaKeyboard: boolean;
  /** What had the focus when the menu opened; it gets the focus back. */
  opener: HTMLElement | null;
  /**
   * The opener is a text field: the focus stays in it, so its caret and selection survive
   * and nothing that reacts to the field losing focus runs.
   */
  keepFocus: boolean;
}

/** Something an item of the menu could not do, said where the menu was. */
export interface MenuProblem {
  id: number;
  message: string;
  x: number;
  y: number;
}

/** The menu on screen, if any, and the last problem. Read by `ContextMenuHost.svelte`. */
export const contextMenuState = $state<{ open: OpenMenu | null; problem: MenuProblem | null }>({
  open: null,
  problem: null,
});

/** How long a problem stays on screen. */
export const MENU_PROBLEM_MS = 5000;

const areas: MenuArea[] = [];
const targets = new WeakMap<Element, MenuSource>();

let environment = { desktop: isTauriRuntime(), dev: import.meta.env.DEV };
let nextId = 1;
let host: { component: Record<string, unknown>; element: HTMLElement } | null = null;
/** Where the last menu was opened: a problem of one of its items is shown there. */
let lastOpenedAt = { x: 16, y: 16 };
let problemTimer: ReturnType<typeof setTimeout> | null = null;
let installed: (() => void) | null = null;
/** A menu opened from the keyboard is followed by the webview's own event; it is dropped. */
let keyboardOpenedAt = -Infinity;

export const isSeparator = (entry: MenuItem | MenuSeparator): entry is MenuSeparator =>
  'separator' in entry;

/** Editable text: an input that takes typing, a textarea or editable content. */
export function isEditableElement(el: Element | null): el is HTMLElement {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(
      el.type,
    );
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

/**
 * What is shown from a source's entries: no empty slots, no item without an action, no
 * separator at an edge or beside another one, nested items one level deep.
 */
export function normalizeMenu(entries: MenuEntry[] | null | undefined | false, nested = false): Array<MenuItem | MenuSeparator> {
  const out: Array<MenuItem | MenuSeparator> = [];
  for (const entry of entries || []) {
    if (!entry) continue;
    if ('separator' in entry) {
      if (out.length > 0 && !isSeparator(out[out.length - 1])) out.push({ separator: true });
      continue;
    }
    if (entry.submenu) {
      const submenu = nested ? [] : normalizeMenu(entry.submenu, true);
      if (submenu.length > 0) out.push({ ...entry, submenu, run: undefined });
      continue;
    }
    if (entry.run) out.push(entry);
  }
  while (out.length > 0 && isSeparator(out[out.length - 1])) out.pop();
  return out;
}

/** Destructive items go last, under a separator of their own. */
function destructiveLast(items: Array<MenuItem | MenuSeparator>): Array<MenuItem | MenuSeparator> {
  const destructive = items.filter((entry): entry is MenuItem => !isSeparator(entry) && Boolean(entry.destructive));
  if (destructive.length === 0) return items;
  const rest = items.filter((entry) => isSeparator(entry) || !entry.destructive);
  return normalizeMenu([...rest, { separator: true }, ...destructive]);
}

/** Selected page text that touches `target`; empty when there is none. */
export function selectionTouching(target: Element): string {
  const selection = typeof window === 'undefined' ? null : window.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return '';
  const text = selection.toString();
  if (!text.trim()) return '';
  try {
    return selection.getRangeAt(0).intersectsNode(target) ? text : '';
  } catch {
    return '';
  }
}

/**
 * The menu for a right-click on `target`: the sections of every source from the target
 * outwards, the innermost first, until an exclusive one.
 */
export function resolveMenu(
  target: Element,
  at: { x: number; y: number; viaKeyboard: boolean; asked?: boolean; selection?: string },
): { label: string; items: Array<MenuItem | MenuSeparator> } | null {
  const base = {
    target,
    ...at,
    asked: Boolean(at.asked),
    selection: at.selection ?? selectionTouching(target),
    desktop: environment.desktop,
  };
  const sections: Array<MenuItem | MenuSeparator>[] = [];
  let label: string | undefined;

  outer: for (let el: Element | null = target; el; el = el.parentElement) {
    const here: MenuSource[] = [];
    const bound = targets.get(el);
    if (bound) here.push(bound);
    const matching = areas
      .filter((area) => el.matches(area.selector))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    here.push(...matching);
    for (const source of here) {
      if (source.desktopOnly && !environment.desktop && !base.asked) continue;
      const items = normalizeMenu(source.items({ ...base, element: el }));
      if (items.length === 0) continue;
      sections.push(items);
      label ??= source.label;
      if (source.exclusive) break outer;
    }
  }

  if (sections.length === 0) return null;
  const joined = sections.flatMap((section, index) =>
    index === 0 ? section : [{ separator: true } as MenuSeparator, ...section],
  );
  return { label: label ?? 'Context menu', items: destructiveLast(joined) };
}

/** Declare what a right-click offers on the elements a selector names. Returns the undo. */
export function registerMenuArea(area: MenuArea): () => void {
  const existing = areas.findIndex((a) => a.id === area.id);
  if (existing >= 0) areas.splice(existing, 1);
  areas.push(area);
  installContextMenu();
  return () => {
    const index = areas.indexOf(area);
    if (index >= 0) areas.splice(index, 1);
  };
}

/** Svelte action: declare what a right-click offers on this element. */
export function menuTarget(node: Element, source: MenuSource | null | undefined) {
  const set = (next: MenuSource | null | undefined) => {
    if (next) targets.set(node, next);
    else targets.delete(node);
  };
  set(source);
  installContextMenu();
  return {
    update: set,
    destroy() {
      targets.delete(node);
    },
  };
}

function ensureHost(): void {
  if (typeof document === 'undefined') return;
  if (host?.element.isConnected) return;
  if (host) {
    // The page was replaced under the menu (a test, a dev page): start again.
    void unmount(host.component);
    host = null;
  }
  const element = document.createElement('div');
  element.dataset.contextMenuHost = '';
  document.body.appendChild(element);
  host = { element, component: mount(ContextMenuHost, { target: element }) as Record<string, unknown> };
}

/** Show a menu at a window position. Nothing is shown when no entry has an action. */
export function openContextMenu(request: {
  x: number;
  y: number;
  items: MenuEntry[];
  label?: string;
  /** Show the label above the items. */
  heading?: boolean;
  viaKeyboard?: boolean;
  /** What gets the focus back; the focused element when left out. */
  opener?: HTMLElement | null;
}): boolean {
  const items = destructiveLast(normalizeMenu(request.items));
  if (items.length === 0) {
    closeContextMenu();
    return false;
  }
  ensureHost();
  dismissMenuProblem();
  lastOpenedAt = { x: request.x, y: request.y };
  const active = document.activeElement;
  const opener =
    request.opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
  contextMenuState.open = {
    id: nextId++,
    x: request.x,
    y: request.y,
    label: request.label ?? 'Context menu',
    heading: Boolean(request.heading),
    items,
    viaKeyboard: Boolean(request.viaKeyboard),
    opener,
    keepFocus: isEditableElement(opener),
  };
  return true;
}

/**
 * Show, under `button`, what a right-click on `target` offers: the visible way to a menu on
 * a touch screen. `selection` is the text that was selected when the button was pressed; the
 * press itself may already have cleared it.
 */
export function openMenuOf(target: Element, button: HTMLElement, selection?: string): boolean {
  const box = button.getBoundingClientRect();
  const at = { x: Math.round(box.left), y: Math.round(box.bottom + 4), viaKeyboard: false };
  const menu = resolveMenu(target, { ...at, asked: true, selection });
  return menu ? openContextMenu({ ...at, ...menu, opener: button }) : false;
}

/** Close the menu. With `restoreFocus`, the opener has the focus afterwards. */
export function closeContextMenu(options: { restoreFocus?: boolean } = {}): void {
  const open = contextMenuState.open;
  if (!open) return;
  contextMenuState.open = null;
  if (options.restoreFocus && open.opener?.isConnected) open.opener.focus({ preventScroll: true });
}

/**
 * Tell the user that a menu item failed (the clipboard refused, for example), for an area
 * that has no place of its own to say so. The message is shown where the menu was, announced
 * to assistive technology, and goes away by itself, on a press or when another menu opens.
 */
export function reportMenuProblem(message: string): void {
  const text = message.trim();
  if (!text || typeof document === 'undefined') return;
  ensureHost();
  if (problemTimer) clearTimeout(problemTimer);
  const problem: MenuProblem = { id: nextId++, message: text, ...lastOpenedAt };
  contextMenuState.problem = problem;
  problemTimer = setTimeout(() => {
    if (contextMenuState.problem?.id === problem.id) dismissMenuProblem();
  }, MENU_PROBLEM_MS);
}

export function dismissMenuProblem(): void {
  if (problemTimer) clearTimeout(problemTimer);
  problemTimer = null;
  contextMenuState.problem = null;
}

function insideMenu(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-context-menu]') !== null;
}

/** A little longer than Chrome takes, so that its own event comes first where there is one. */
export const LONG_PRESS_MS = 600;
/** A finger that moves further than this scrolls or swipes. */
const LONG_PRESS_SLOP_PX = 10;
let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
/** When the last long press opened a menu: a late event of the browser's own is dropped. */
let pressedAt = -Infinity;
let dropClick = false;

function cancelPress(): void {
  if (press) clearTimeout(press.timer);
  press = null;
}

/** Holding selectable text selects it, and holding a picture or a link asks the phone. */
function pressable(target: Element): boolean {
  if (insideMenu(target) || isEditableElement(target) || target.closest('img, a[href]')) return false;
  if (target.closest('button, [role="button"]')) return true;
  const style = getComputedStyle(target);
  return (style.userSelect || style.getPropertyValue('-webkit-user-select')) === 'none';
}

function handlePressStart(event: PointerEvent): void {
  cancelPress();
  dropClick = false;
  const target = event.target;
  if (event.pointerType !== 'touch' || !event.isPrimary || !(target instanceof Element) || !pressable(target)) return;
  const { clientX: x, clientY: y } = event;
  const timer = setTimeout(() => {
    press = null;
    const menu = target.isConnected ? resolveMenu(target, { x, y, viaKeyboard: false }) : null;
    if (!menu) return;
    pressedAt = performance.now();
    // Lifting the finger is not a tap on what was held.
    dropClick = true;
    openContextMenu({ x, y, ...menu });
  }, LONG_PRESS_MS);
  press = { timer, x, y };
}

function handlePressMove(event: PointerEvent): void {
  if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP_PX) cancelPress();
}

function handleClickAfterPress(event: MouseEvent): void {
  if (!dropClick) return;
  dropClick = false;
  event.preventDefault();
  event.stopPropagation();
}

function handleContextMenu(event: MouseEvent): void {
  cancelPress();
  // Something closer to the element already answered (a pane with a menu of its own).
  if (event.defaultPrevented) return;
  if (insideMenu(event.target)) {
    event.preventDefault();
    return;
  }
  if (performance.now() - keyboardOpenedAt < 500 || performance.now() - pressedAt < 1000) {
    event.preventDefault();
    return;
  }
  // Development builds: Shift + right-click is the webview's own menu, with Inspect.
  if (environment.dev && event.shiftKey && event.button === 2) return;

  const target = event.target instanceof Element ? event.target : null;
  const menu = target ? resolveMenu(target, { x: event.clientX, y: event.clientY, viaKeyboard: false }) : null;
  if (menu) {
    event.preventDefault();
    openContextMenu({ x: event.clientX, y: event.clientY, ...menu });
    return;
  }
  closeContextMenu();
  // Nothing to offer: no menu at all in the desktop app. A browser keeps its own.
  if (environment.desktop) event.preventDefault();
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || contextMenuState.open) return;
  const asked = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
  if (!asked || event.ctrlKey || event.altKey || event.metaKey) return;
  const target = document.activeElement;
  if (!(target instanceof HTMLElement) || target === document.body) return;
  const rect = target.getBoundingClientRect();
  const at = { x: Math.round(rect.left + Math.min(rect.width / 2, 24)), y: Math.round(rect.bottom), viaKeyboard: true };
  const menu = resolveMenu(target, at);
  if (!menu) return;
  event.preventDefault();
  keyboardOpenedAt = performance.now();
  openContextMenu({ ...at, ...menu, opener: target });
}

/**
 * Answer right-clicks in this window. Called once at startup; registering an area or a
 * target calls it too, so a component mounted on its own (a test, a dev page) has its menu.
 */
export function installContextMenu(): () => void {
  if (installed || typeof document === 'undefined') return installed ?? (() => {});
  document.addEventListener('contextmenu', handleContextMenu);
  document.addEventListener('keydown', handleKeydown);
  const presses = new AbortController();
  const options = { capture: true, passive: true, signal: presses.signal };
  document.addEventListener('pointerdown', handlePressStart, options);
  document.addEventListener('pointermove', handlePressMove, options);
  document.addEventListener('pointerup', cancelPress, options);
  document.addEventListener('pointercancel', cancelPress, options);
  document.addEventListener('scroll', cancelPress, options);
  document.addEventListener('click', handleClickAfterPress, { capture: true, signal: presses.signal });
  ensureHost();
  installed = () => {
    document.removeEventListener('contextmenu', handleContextMenu);
    document.removeEventListener('keydown', handleKeydown);
    presses.abort();
    cancelPress();
    dropClick = false;
    contextMenuState.open = null;
    dismissMenuProblem();
    if (host) {
      void unmount(host.component);
      host.element.remove();
      host = null;
    }
    installed = null;
  };
  return installed;
}

/** Tests: choose the runtime the menu believes it is in, and forget what was registered. */
export function _resetContextMenuForTest(next: { desktop?: boolean; dev?: boolean } = {}): void {
  installed?.();
  areas.length = 0;
  keyboardOpenedAt = -Infinity;
  pressedAt = -Infinity;
  environment = { desktop: next.desktop ?? true, dev: next.dev ?? false };
}
