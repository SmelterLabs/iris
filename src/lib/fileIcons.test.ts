import { describe, expect, it } from 'vitest';
import { fileIcon } from './fileIcons';
import source from './fileIcons.ts?raw';

const iconsIn = (files: Record<string, unknown>) =>
  Object.keys(files).map((path) => path.split('/').pop()!.replace('.svg', '')).sort();

describe('file icons', () => {
  it.each([
    ['docs/guide.md', 'markdown'],
    ['C:\\workspace\\demo-app\\src\\Main.TSX', 'typescript-react'],
    ['images/base/Dockerfile', 'docker'],
    ['.gitignore', 'git'],
    ['offers/budget.xlsx', 'ms-excel'],
    ['clip.mp4', 'file'],
  ])('%s gets %s', (path, icon) => {
    expect(fileIcon(path)).toBe(icon);
  });

  it('draws every icon in both themes', async () => {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as { readFileSync(path: URL, encoding: 'utf8'): string };
    const css = fs.readFileSync(new URL('../theme/file-icons.css', import.meta.url), 'utf8');
    const icons = iconsIn(import.meta.glob('../assets/file-icons/dusk/*.svg'));
    expect(iconsIn(import.meta.glob('../assets/file-icons/morning/*.svg'))).toEqual(icons);
    const named = [...source.matchAll(/^ {2}'?([a-z-]+)'?: '/gm)].map((match) => match[1]);
    expect([...named, 'file'].sort()).toEqual(icons);
    for (const icon of icons) {
      const rule = `[data-file-icon='${icon}']::before { background-image: url('../assets/file-icons/`;
      expect(css).toContain(`\n${rule}dusk/${icon}.svg'); }`);
      expect(css).toContain(`:root[data-theme='morning'] ${rule}morning/${icon}.svg'); }`);
    }
  });
});
