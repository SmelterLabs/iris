/**
 * Menu transparency: how see-through floating surfaces are (popup menus, the model
 * picker, the slash palette, dialogs).
 *
 * The look itself is CSS: the `--float-*` tokens of the theme and the `.iris-float` rules
 * in `theme/glass.css`. This module only names the levels and writes the chosen one to
 * the root element, where those rules read it. The system's reduced-transparency and
 * increased-contrast preferences make every surface opaque whatever is chosen here.
 */
import type { MenuTransparency } from './types';

export type { MenuTransparency };

export interface MenuTransparencyOption {
  id: MenuTransparency;
  label: string;
  description: string;
}

export const DEFAULT_MENU_TRANSPARENCY: MenuTransparency = 'glass';

export const MENU_TRANSPARENCY_OPTIONS: MenuTransparencyOption[] = [
  {
    id: 'glass',
    label: 'Glass',
    description: 'Menus and dialogs are frosted glass: what is behind them shows as soft, blurred colour.',
  },
  {
    id: 'more-solid',
    label: 'More solid',
    description: 'Menus and dialogs let only a hint of what is behind them through.',
  },
  {
    id: 'solid',
    label: 'Solid',
    description: 'Menus and dialogs are opaque and nothing is blurred.',
  },
];

/** Attribute on the root element that the stylesheet reads the level from. */
export const MENU_TRANSPARENCY_ATTRIBUTE = 'data-menu-glass';

/** Read a stored value; anything unknown (or missing) becomes the default level. */
export function parseMenuTransparency(value: unknown): MenuTransparency {
  const match = MENU_TRANSPARENCY_OPTIONS.find((option) => option.id === value);
  return match ? match.id : DEFAULT_MENU_TRANSPARENCY;
}

export function menuTransparencyOption(level: MenuTransparency): MenuTransparencyOption {
  return MENU_TRANSPARENCY_OPTIONS.find((option) => option.id === level) ?? MENU_TRANSPARENCY_OPTIONS[0];
}

/** Make `level` the level of every floating surface in the document. */
export function applyMenuTransparency(level: MenuTransparency, root: Element = document.documentElement): void {
  root.setAttribute(MENU_TRANSPARENCY_ATTRIBUTE, level);
}
