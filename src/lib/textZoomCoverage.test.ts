/**
 * Guards against reintroducing fixed pixel font sizes across the app's scaled regions
 * (top bar, status bar, workspace rail, Settings, dialogs, menus, chat, and sidebar).
 *
 * All UI text in covered regions must use Tailwind's scaled tokens (`text-xs`, `text-sm`, …),
 * `text-scaled-[Npx]`, or a CSS `font-size` expression referencing `var(--iris-text-scale, 1)`.
 * Code viewers (`.iris-artifact-code`), terminal output (xterm.js), and HTML previews (iframe)
 * intentionally keep their own sizing rules.
 */
import { describe, expect, it } from 'vitest';

interface DirEntryLike {
  name: string;
  isDirectory(): boolean;
}

interface NodeFsLike {
  readdirSync(dir: string, options: { withFileTypes: true }): DirEntryLike[];
  readFileSync(file: string, encoding: 'utf8'): string;
}

interface NodePathLike {
  join(...parts: string[]): string;
  dirname(p: string): string;
  relative(from: string, to: string): string;
}

interface NodeUrlLike {
  fileURLToPath(url: URL): string;
}

async function loadNodeHelpers() {
  const fsId = 'node:fs';
  const pathId = 'node:path';
  const urlId = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsId)) as NodeFsLike;
  const path = (await import(/* @vite-ignore */ pathId)) as NodePathLike;
  const url = (await import(/* @vite-ignore */ urlId)) as NodeUrlLike;
  const srcRoot = url.fileURLToPath(new URL('..', import.meta.url));
  return { fs, path, srcRoot };
}

function walkFiles(fs: NodeFsLike, path: NodePathLike, srcRoot: string, dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Dev-only standalone visual check harnesses live under src/dev/.
      if (entry.name === 'dev' && dir === srcRoot) continue;
      out.push(...walkFiles(fs, path, srcRoot, full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

const FIXED_TAILWIND_TEXT_RE = /(?<![\w-])(?:[a-z0-9-]+:)*text-\[\d+(?:\.\d+)?px\]/g;
const FIXED_CSS_FONT_SIZE_RE = /font-size\s*:\s*\d+(?:\.\d+)?px\s*;/g;
const CSS_ZOOM_RE = /(?:^|[;{])\s*zoom\s*:/m;

/**
 * Exact, audited exceptions where fixed pixel font-size is intentional:
 * - `.iris-artifact-code` in `src/theme/glass.css`: code and diff source viewer keeps its own
 *   sizing rule independent of App text size.
 */
const ALLOWED_FIXED_CSS_RULES: ReadonlyMap<string, number> = new Map([
  ['src/theme/glass.css', 1],
]);

describe('app-wide text scaling coverage', () => {
  it('uses no fixed Tailwind text-[Npx] classes in production Svelte components', async () => {
    const { fs, path, srcRoot } = await loadNodeHelpers();
    const repoRoot = path.dirname(srcRoot);
    const violations: string[] = [];
    for (const file of walkFiles(fs, path, srcRoot, srcRoot, '.svelte')) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line: string, idx: number) => {
        const hits = line.match(FIXED_TAILWIND_TEXT_RE);
        if (hits) {
          violations.push(`${rel}:${idx + 1}: ${hits.join(', ')}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('uses no fixed pixel font-size declarations in Svelte <style> blocks', async () => {
    const { fs, path, srcRoot } = await loadNodeHelpers();
    const repoRoot = path.dirname(srcRoot);
    const violations: string[] = [];
    for (const file of walkFiles(fs, path, srcRoot, srcRoot, '.svelte')) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
      const text = fs.readFileSync(file, 'utf8');
      const styleStart = text.indexOf('<style');
      if (styleStart < 0) continue;
      const beforeLines = text.slice(0, styleStart).split(/\r?\n/).length - 1;
      const styleLines = text.slice(styleStart).split(/\r?\n/);
      styleLines.forEach((line: string, idx: number) => {
        if (line.includes('--iris-text-scale')) return;
        const hits = line.match(FIXED_CSS_FONT_SIZE_RE);
        if (hits) {
          violations.push(`${rel}:${beforeLines + idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('uses no fixed pixel font-size in stylesheets outside the explicit code-viewer allowlist', async () => {
    const { fs, path, srcRoot } = await loadNodeHelpers();
    const repoRoot = path.dirname(srcRoot);
    const cssFiles = walkFiles(fs, path, srcRoot, srcRoot, '.css');
    const unexpected: string[] = [];

    for (const file of cssFiles) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      const hits: string[] = [];
      lines.forEach((line: string, idx: number) => {
        if (line.includes('--iris-text-scale')) return;
        if (FIXED_CSS_FONT_SIZE_RE.test(line)) {
          hits.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
        FIXED_CSS_FONT_SIZE_RE.lastIndex = 0;
      });
      const allowed = ALLOWED_FIXED_CSS_RULES.get(rel) ?? 0;
      if (hits.length !== allowed) {
        unexpected.push(...hits);
      }
    }

    expect(unexpected).toEqual([]);

    // Confirm the code viewer in Artifacts still keeps its own fixed 12px rule.
    const glass = fs.readFileSync(path.join(srcRoot, 'theme', 'glass.css'), 'utf8');
    const codeRuleStart = glass.indexOf('.iris-artifact-code {');
    expect(codeRuleStart).toBeGreaterThan(-1);
    const codeRule = glass.slice(codeRuleStart, glass.indexOf('}', codeRuleStart));
    expect(codeRule).toContain('font-size: 12px;');
  });

  it('never uses CSS zoom anywhere in stylesheets or Svelte components', async () => {
    const { fs, path, srcRoot } = await loadNodeHelpers();
    const repoRoot = path.dirname(srcRoot);
    const violations: string[] = [];
    for (const ext of ['.css', '.svelte']) {
      for (const file of walkFiles(fs, path, srcRoot, srcRoot, ext)) {
        const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
        const text = fs.readFileSync(file, 'utf8');
        if (CSS_ZOOM_RE.test(text)) {
          violations.push(rel);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
