/**
 * Helpers for tests that open the shared right-click menu on a mounted component.
 * Call `_resetContextMenuForTest({ desktop: true })` in `beforeEach`, and again in `afterEach`.
 */
import { flushSync } from 'svelte';

/** The menu on screen, or null. */
export const shownMenu = () => document.querySelector<HTMLElement>('[data-context-menu]');

/** The labels of the menu on screen, top to bottom, with `—` for a separator. */
export const menuLabels = () =>
  [...(shownMenu()?.children ?? [])].map((el) =>
    el.getAttribute('role') === 'separator' ? '—' : (el.querySelector('span')?.textContent?.trim() ?? ''),
  );

/** One item of the menu on screen, by the action id its area gave it. */
export const menuItemById = (id: string) =>
  document.querySelector<HTMLButtonElement>(`[data-context-menu] [role="menuitem"][data-item="${id}"]`);

export function rightClick(target: Element, at: { x: number; y: number } = { x: 20, y: 20 }): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: at.x,
    clientY: at.y,
  });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

/** Click an item of the menu on screen. Throws when the menu does not have it. */
export function chooseMenuItem(id: string): void {
  const item = menuItemById(id);
  if (!item) throw new Error(`The menu has no "${id}" item. It shows: ${menuLabels().join(', ') || 'nothing'}`);
  item.click();
  flushSync();
}
