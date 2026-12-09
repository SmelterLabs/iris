import { describe, expect, it } from 'vitest';
import {
  ICON_SOURCES,
  extractSvgBody,
  hasBrandIcon,
  iconDrawing,
  isInkIcon,
  scopeSvgIds,
  type BrandIconId,
} from './labIcons';

/** Every logo file in the folder, whether or not it is imported by `labIcons.ts`. */
const FILES = import.meta.glob('../assets/lab-icons/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const ICON_IDS = Object.keys(ICON_SOURCES) as BrandIconId[];

/**
 * The marks that are officially black with a white variant and have no colour version in
 * the logo source. They draw in the text colour. Adding a logo here is a decision to ship
 * it without colour; everything else must be a colour file.
 */
const INK_ICONS: BrandIconId[] = [
  'openai',
  'grok',
  'moonshot',
  'zai',
  'xiaomimimo',
  'nousresearch',
  'openrouter',
  'opencode',
  'ollama',
  'lmstudio',
  'vercel',
  'kilocode',
  'nebius',
  'gmicloud',
  'groq',
  'githubcopilot',
  'commandcode',
];

function readAsset(name: string): Promise<string> {
  const fsModuleId = 'node:fs';
  return (
    import(/* @vite-ignore */ fsModuleId) as Promise<{
      readFileSync: (path: URL, encoding: 'utf8') => string;
    }>
  ).then((fs) => fs.readFileSync(new URL(`../assets/lab-icons/${name}`, import.meta.url), 'utf8'));
}

describe('bundled product, lab and provider logos', () => {
  it('imports every file in the folder and nothing else', () => {
    const onDisk = Object.values(FILES).sort();
    const imported = Object.values(ICON_SOURCES).sort();
    expect(onDisk.length).toBeGreaterThan(0);
    expect(imported).toEqual(onDisk);
  });

  it('ships the licence and the source of the logo set next to the files', async () => {
    const licence = await readAsset('LICENSE');
    expect(licence).toContain('MIT License');
    expect(licence).toContain('Permission is hereby granted');
    const readme = await readAsset('README.md');
    expect(readme).toContain('@lobehub/icons-static-svg');
    // Every bundled file is listed with what it is used for.
    for (const path of Object.keys(FILES)) {
      const file = path.slice(path.lastIndexOf('/') + 1);
      expect([file, readme.includes(`\`${file}\``)]).toEqual([file, true]);
    }
  });

  it('keeps every logo on a 24 by 24 view box and self-contained', () => {
    for (const [path, source] of Object.entries(FILES)) {
      const problems: string[] = [];
      if (!/<svg[^>]*viewBox="0 0 24 24"/.test(source)) problems.push('view box is not 0 0 24 24');
      if (/<script|<image|<foreignObject|<style|\son\w+=/i.test(source)) {
        problems.push('holds something other than a drawing');
      }
      // A reference may only point at an id the same file defines.
      const ids = new Set([...source.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
      for (const ref of source.matchAll(/url\(([^)]*)\)|href="([^"]*)"/g)) {
        const target = ref[1] ?? ref[2];
        if (!target.startsWith('#') || !ids.has(target.slice(1))) {
          problems.push(`references ${target}`);
        }
      }
      expect([path, problems]).toEqual([path, []]);
    }
  });

  it('draws in colour, except the marks that are officially black or white', () => {
    const ink = ICON_IDS.filter((id) => isInkIcon(id));
    expect(ink.sort()).toEqual([...INK_ICONS].sort());
    expect(isInkIcon('generic')).toBe(true);
  });

  it('paints nothing in a fixed black or white outside a mask', () => {
    // A fixed near-black or near-white shape would vanish on one of the two themes.
    for (const id of ICON_IDS) {
      const visible = iconDrawing(id).body.replace(/<mask[\s\S]*?<\/mask>/g, '');
      const flat = [...visible.matchAll(/fill="(#(?:000|000000|fff|ffffff)|black|white)"/gi)].map(
        (m) => m[1],
      );
      expect([id, flat]).toEqual([id, []]);
    }
  });

  it('lets a dark theme redraw the colours that are too dark for it, and only those', () => {
    const fireworks = iconDrawing('fireworks').body;
    expect(fireworks).toContain('style="fill:var(--logo-dark-fill,#5019C5)"');
    expect(fireworks).not.toContain('fill="#5019C5"');
    expect(iconDrawing('deepinfra').body).toContain('style="fill:var(--logo-dark-fill,#2A3275)"');
    expect(iconDrawing('deepinfra').body).toContain('fill="#5699DB"');
    // Still colour logos: on a theme that does not set the property they keep their colour.
    expect([isInkIcon('fireworks'), isInkIcon('deepinfra')]).toEqual([false, false]);
    const redrawn = ICON_IDS.filter((id) => iconDrawing(id).body.includes('--logo-dark-fill'));
    expect(redrawn.sort()).toEqual(['deepinfra', 'fireworks']);
  });

  it('extracts the drawable content without the outer svg or its title', () => {
    expect(
      extractSvgBody('<svg viewBox="0 0 24 24"><title>Lab</title><path d="M0 0h24v24z"></path></svg>'),
    ).toBe('<path d="M0 0h24v24z"></path>');
    expect(extractSvgBody('not an svg')).toBe('');
    for (const id of ICON_IDS) {
      const { body } = iconDrawing(id);
      expect([id, body.includes('<path'), /<title|<svg/.test(body)]).toEqual([id, true, false]);
    }
  });

  it('keeps the fill rule of the file and knows which drawings define ids', () => {
    expect(iconDrawing('openai').fillRule).toBe('evenodd');
    expect(iconDrawing('claude').fillRule).toBeNull();
    expect(iconDrawing('claude').hasIds).toBe(false);
    expect(iconDrawing('antigravity').hasIds).toBe(true);
  });

  it('gives each copy of a drawing its own ids', () => {
    const body =
      '<defs><linearGradient id="g"><stop stop-color="#123456"></stop></linearGradient></defs>' +
      '<path d="M0 0h24v24z" fill="url(#g)"></path><use href="#g"></use>';
    expect(scopeSvgIds(body, 'a1')).toBe(
      '<defs><linearGradient id="g-a1"><stop stop-color="#123456"></stop></linearGradient></defs>' +
        '<path d="M0 0h24v24z" fill="url(#g-a1)"></path><use href="#g-a1"></use>',
    );
    for (const id of ICON_IDS.filter((icon) => iconDrawing(icon).hasIds)) {
      const scoped = scopeSvgIds(iconDrawing(id).body, 'x9');
      const defined = [...scoped.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      const used = [...scoped.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
      expect([id, defined.every((value) => value.endsWith('-x9'))]).toEqual([id, true]);
      expect([id, used.every((value) => defined.includes(value))]).toEqual([id, true]);
    }
  });

  it('draws the neutral mark for the generic icon and for an unknown id', () => {
    expect(iconDrawing('generic').body).toContain('<path');
    expect(iconDrawing('not-a-real-icon' as never)).toBe(iconDrawing('generic'));
    expect(hasBrandIcon('claude')).toBe(true);
    expect(hasBrandIcon('generic')).toBe(false);
  });
});
