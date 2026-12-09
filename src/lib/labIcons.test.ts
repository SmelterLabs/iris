import { describe, expect, it } from 'vitest';
import { ICON_SOURCES, extractSvgBody, hasBrandIcon, iconBody } from './labIcons';
import { LABS } from './modelDisplay';

/** Every logo file in the folder, whether or not it is imported by `labIcons.ts`. */
const FILES = import.meta.glob('../assets/lab-icons/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('bundled lab and provider logos', () => {
  it('has a logo for every lab', () => {
    for (const lab of Object.keys(LABS)) {
      expect([lab, hasBrandIcon(lab)]).toEqual([lab, true]);
    }
  });

  it('imports every file in the folder and nothing else', () => {
    const onDisk = Object.values(FILES).sort();
    const imported = Object.values(ICON_SOURCES).sort();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(imported).toEqual(onDisk);
  });

  it('ships the licence of the logo set next to the files', async () => {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const licence = fs.readFileSync(new URL('../assets/lab-icons/LICENSE', import.meta.url), 'utf8');
    expect(licence).toContain('MIT License');
    expect(licence).toContain('Permission is hereby granted');
  });

  it('keeps every logo monochrome, on a 24 by 24 view box, and self-contained', () => {
    for (const [path, source] of Object.entries(FILES)) {
      const problems: string[] = [];
      if (!/viewBox="0 0 24 24"/.test(source)) problems.push('view box is not 0 0 24 24');
      if (!/<svg[^>]*fill="currentColor"/.test(source)) problems.push('does not fill with currentColor');
      // A fixed colour would not follow the theme; a reference could load something.
      if (/(fill|stroke)="(?!currentColor|none)[^"]*"/.test(source)) problems.push('has a fixed colour');
      if (/<script|<image|<use|href=|url\(|<style|\son\w+=/i.test(source)) {
        problems.push('references something outside itself');
      }
      expect([path, problems]).toEqual([path, []]);
    }
  });

  it('extracts the drawable content without the outer svg or its title', () => {
    expect(
      extractSvgBody('<svg viewBox="0 0 24 24"><title>Lab</title><path d="M0 0h24v24z"></path></svg>'),
    ).toBe('<path d="M0 0h24v24z"></path>');
    expect(extractSvgBody('not an svg')).toBe('');
    for (const id of Object.keys(ICON_SOURCES)) {
      const body = iconBody(id as keyof typeof ICON_SOURCES);
      expect([id, body.includes('<path'), /<title|<svg/.test(body)]).toEqual([id, true, false]);
    }
  });

  it('draws the neutral mark for the generic icon and for an unknown id', () => {
    expect(iconBody('generic')).toContain('<path');
    expect(iconBody('not-a-real-icon' as never)).toBe(iconBody('generic'));
  });
});
