/**
 * Keyboard support shared by the sidebar's popup menus.
 *
 * Arrow Up/Down, Home and End move focus between the menu's enabled items. Returns true
 * when the key was handled, so the caller can leave every other key to its own logic.
 */
export function moveMenuFocus(menu: HTMLElement, e: KeyboardEvent): boolean {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return false;

  const items = [
    ...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])'),
  ];
  if (items.length === 0) return false;

  const current = items.indexOf(document.activeElement as HTMLElement);
  let next: number;
  if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = items.length - 1;
  else if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
  else next = current <= 0 ? items.length - 1 : current - 1;

  e.preventDefault();
  items[next].focus();
  return true;
}

/** Svelte action: render the node as a child of `<body>`, outside any clipping pane. */
export function portal(node: HTMLElement) {
  document.body.appendChild(node);
  return {
    destroy() {
      node.remove();
    },
  };
}

/**
 * Top-left corner for a popup of the given size so it stays inside the window: placed at
 * the preferred point, shifted left or up when it would overflow, never past the margin.
 */
export function clampPopupPosition(
  preferred: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { x: number; y: number } {
  const maxX = viewport.width - size.width - margin;
  const maxY = viewport.height - size.height - margin;
  return {
    x: Math.round(Math.max(margin, Math.min(preferred.x, maxX))),
    y: Math.round(Math.max(margin, Math.min(preferred.y, maxY))),
  };
}

/**
 * Top-left corner for a menu opened at the pointer: below and to the right of it, flipped
 * to the other side of the pointer when it would overflow, and never past the margin.
 */
export function pointerPopupPosition(
  at: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { x: number; y: number } {
  const x = at.x + size.width + margin > viewport.width ? at.x - size.width : at.x;
  const y = at.y + size.height + margin > viewport.height ? at.y - size.height : at.y;
  return clampPopupPosition({ x, y }, size, viewport, margin);
}
