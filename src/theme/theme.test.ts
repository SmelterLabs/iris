import { describe, expect, it } from 'vitest';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}

async function readThemeFile(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('Dusk to Morning Glass theme', () => {
  it('forbids literal color values inside glass.css', async () => {
    const glassCss = await readThemeFile('./glass.css');
    expect(glassCss.length).toBeGreaterThan(0);
    const stripped = stripCssComments(glassCss);
    const literalColors = stripped.match(/(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()/g) ?? [];
    expect(literalColors).toEqual([]);
  });

  it('defines all required Dusk to Morning Glass tokens in dusk.css', async () => {
    const duskCss = await readThemeFile('./dusk.css');
    const requiredTokens = [
      '--bg',
      '--glass-ambient',
      '--glass-panel',
      '--glass-panel-strong',
      '--glass-card',
      '--glass-card-hover',
      '--glass-pill',
      '--glass-pill-hover',
      '--glass-float',
      '--glass-edge',
      '--glass-sheen',
      '--glass-hairline',
      '--glass-hairline-strong',
      '--glass-lift',
      '--glass-lift-near',
      '--glass-selected-edge',
      '--g-blur-pane',
      '--g-blur-float',
      '--g-blur-pill',
      '--g-pane',
      '--g-pill-shadow',
    ];

    for (const token of requiredTokens) {
      expect(duskCss).toContain(`${token}:`);
    }
  });

  it('anchors the dual-light ambient canvas with background-attachment: fixed', async () => {
    const glassCss = await readThemeFile('./glass.css');
    expect(glassCss).toContain('background: var(--glass-ambient), var(--bg);');
    expect(glassCss).toContain('background-attachment: fixed;');
  });

  it('imports dusk.css and glass.css from app.css', async () => {
    const appCss = await readThemeFile('../app.css');
    expect(appCss).toContain('@import "./theme/dusk.css";');
    expect(appCss).toContain('@import "./theme/glass.css";');
  });
});
