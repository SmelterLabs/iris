// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import page from '../../index.html?raw';
import {
  THEME_OPTIONS,
  THEME_STORAGE_KEY,
  activeTheme,
  applyTheme,
  parseTheme,
  rememberedTheme,
  themeOption,
} from './theme.svelte';

const root = document.documentElement;
let light = false;
let changed = new Set<() => void>();

function systemTurns(value: boolean) {
  light = value;
  for (const listener of changed) listener();
}

beforeEach(() => {
  light = false;
  changed = new Set();
  localStorage.clear();
  root.setAttribute('data-theme', 'dusk');
  root.classList.add('dark');
  document.head.innerHTML = '<meta name="theme-color" content="#12101d" />';
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query === '(prefers-color-scheme: light)' && light;
    },
    addEventListener: (_: string, listener: () => void) => changed.add(listener),
    removeEventListener: (_: string, listener: () => void) => changed.delete(listener),
  }));
});

afterEach(() => vi.unstubAllGlobals());

describe('theme', () => {
  it('offers System, Dusk and Morning and stays on Dusk until one is chosen', () => {
    expect(THEME_OPTIONS.map((option) => option.label)).toEqual(['System', 'Dusk', 'Morning']);
    for (const missing of [undefined, null, '', 'light', 3]) expect(parseTheme(missing)).toBe('dusk');
    expect(rememberedTheme()).toBe('dusk');
    expect(themeOption('light' as never).id).toBe('dusk');
  });

  it('shows Morning and remembers it for the next start', () => {
    applyTheme('morning');
    expect(root.getAttribute('data-theme')).toBe('morning');
    expect(root.classList.contains('dark')).toBe(false);
    expect(document.querySelector('meta')?.content).toBe('#f4f6fb');
    expect(activeTheme.name).toBe('morning');
    expect(rememberedTheme()).toBe('morning');
    applyTheme('dusk');
    expect(root.getAttribute('data-theme')).toBe('dusk');
    expect(root.classList.contains('dark')).toBe(true);
    expect(document.querySelector('meta')?.content).toBe('#12101d');
  });

  it('follows the system only while System is chosen', () => {
    const stop = applyTheme('system');
    expect(root.getAttribute('data-theme')).toBe('dusk');
    systemTurns(true);
    expect(root.getAttribute('data-theme')).toBe('morning');
    systemTurns(false);
    expect(root.getAttribute('data-theme')).toBe('dusk');
    stop();
    applyTheme('dusk');
    systemTurns(true);
    expect(root.getAttribute('data-theme')).toBe('dusk');
  });

  it('is in place before the first paint: the script in index.html agrees with applyTheme', () => {
    const script = page.match(/<script data-theme-start>([\s\S]*?)<\/script>/)?.[1] ?? '';
    expect(page.indexOf('data-theme-start')).toBeLessThan(page.indexOf('<body'));
    const seen = () => [
      root.getAttribute('data-theme'),
      root.classList.contains('dark'),
      document.querySelector('meta')?.content,
    ];
    for (const choice of [null, 'dusk', 'morning', 'system', 'nonsense']) {
      for (const systemIsLight of [false, true]) {
        light = systemIsLight;
        applyTheme('dusk');
        if (choice === null) localStorage.removeItem(THEME_STORAGE_KEY);
        else localStorage.setItem(THEME_STORAGE_KEY, choice);
        new Function(script)();
        const atStart = seen();
        applyTheme(rememberedTheme())();
        expect(atStart, `${choice}, light system: ${systemIsLight}`).toEqual(seen());
      }
    }
  });
});
