import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MENU_TRANSPARENCY,
  MENU_TRANSPARENCY_ATTRIBUTE,
  MENU_TRANSPARENCY_OPTIONS,
  applyMenuTransparency,
  menuTransparencyOption,
  parseMenuTransparency,
} from './menuGlass';

describe('menu transparency', () => {
  it('offers Glass, More solid and Solid, with Glass as the default', () => {
    expect(MENU_TRANSPARENCY_OPTIONS.map((option) => option.label)).toEqual(['Glass', 'More solid', 'Solid']);
    expect(DEFAULT_MENU_TRANSPARENCY).toBe('glass');
  });

  it('reads a stored level and falls back to the default for anything else', () => {
    expect(parseMenuTransparency('more-solid')).toBe('more-solid');
    expect(parseMenuTransparency('solid')).toBe('solid');
    expect(parseMenuTransparency(undefined)).toBe('glass');
    expect(parseMenuTransparency('frosted')).toBe('glass');
    expect(parseMenuTransparency(3)).toBe('glass');
  });

  it('describes each level', () => {
    for (const option of MENU_TRANSPARENCY_OPTIONS) {
      expect(menuTransparencyOption(option.id)).toBe(option);
      expect(option.description.length).toBeGreaterThan(0);
    }
  });

  it('writes the level to the root element, where the stylesheet reads it', () => {
    const attributes = new Map<string, string>();
    const root = {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
    } as unknown as Element;
    applyMenuTransparency('solid', root);
    expect(attributes.get(MENU_TRANSPARENCY_ATTRIBUTE)).toBe('solid');
    applyMenuTransparency('glass', root);
    expect(attributes.get(MENU_TRANSPARENCY_ATTRIBUTE)).toBe('glass');
  });

  it('uses the attribute and the level names the stylesheet selects on', async () => {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const glassCss = fs.readFileSync(new URL('../theme/glass.css', import.meta.url), 'utf8');
    for (const option of MENU_TRANSPARENCY_OPTIONS) {
      if (option.id === DEFAULT_MENU_TRANSPARENCY) continue;
      expect(glassCss).toContain(`:root[${MENU_TRANSPARENCY_ATTRIBUTE}="${option.id}"]`);
    }
  });
});
