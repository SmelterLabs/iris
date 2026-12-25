/**
 * The theme: Dusk (dark), Morning (light), or whichever of the two matches the system.
 *
 * The look itself is CSS (`theme/dusk.css`, `theme/morning.css`), selected by an attribute of
 * the root element. This module names the choices, writes the one in force there, and follows
 * the system while the choice is `system`.
 *
 * The choice is saved with the other preferences, which arrive only after the first paint, so
 * it is also kept in this webview's storage. A script in `index.html` reads it from there
 * before anything is drawn; keep the key, the values and the media query of the two in step.
 */
import type { ThemeChoice } from './types';

export type { ThemeChoice };
export type ThemeName = 'dusk' | 'morning';

export interface ThemeOption {
  id: ThemeChoice;
  label: string;
  description: string;
}

/** Also what an installation from before the setting existed keeps. */
export const DEFAULT_THEME: ThemeChoice = 'dusk';

export const THEME_OPTIONS: ThemeOption[] = [
  { id: 'system', label: 'System', description: 'Morning while this device uses light mode, Dusk while it uses dark mode.' },
  { id: 'dusk', label: 'Dusk', description: 'The dark theme.' },
  { id: 'morning', label: 'Morning', description: 'The light theme.' },
];

/** Attribute on the root element that the stylesheets select on. */
export const THEME_ATTRIBUTE = 'data-theme';
export const THEME_STORAGE_KEY = 'iris.theme';
const LIGHT_QUERY = '(prefers-color-scheme: light)';

/** The colour a phone or an installed web app gives the bar around the page. */
const BAR_COLOR: Record<ThemeName, string> = { dusk: '#12101d', morning: '#f4f6fb' };

/** The theme on screen, for the few things that are drawn once from its colours. */
export const activeTheme = $state<{ name: ThemeName }>({ name: 'dusk' });

/** Read a stored value; anything unknown (or missing) becomes the default. */
export function parseTheme(value: unknown): ThemeChoice {
  return THEME_OPTIONS.find((option) => option.id === value)?.id ?? DEFAULT_THEME;
}

export function themeOption(choice: ThemeChoice): ThemeOption {
  const byId = (id: unknown) => THEME_OPTIONS.find((option) => option.id === id);
  return byId(choice) ?? (byId(DEFAULT_THEME) as ThemeOption);
}

/** The choice this webview was last given, until the saved preferences have been read. */
export function rememberedTheme(): ThemeChoice {
  try {
    return parseTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME;
  }
}

function show(name: ThemeName): void {
  const root = document.documentElement;
  root.setAttribute(THEME_ATTRIBUTE, name);
  root.classList.toggle('dark', name === 'dusk');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR_COLOR[name]);
  activeTheme.name = name;
}

/** Show `choice` and remember it for the next start. Returns what stops following the system. */
export function applyTheme(choice: ThemeChoice): () => void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // No storage: the next start draws Dusk until the preferences have been read.
  }
  if (choice !== 'system') {
    show(choice);
    return () => {};
  }
  const light = typeof window.matchMedia === 'function' ? window.matchMedia(LIGHT_QUERY) : null;
  const follow = () => show(light?.matches ? 'morning' : 'dusk');
  follow();
  light?.addEventListener?.('change', follow);
  return () => light?.removeEventListener?.('change', follow);
}
