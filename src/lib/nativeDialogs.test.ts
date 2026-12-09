/**
 * Guard: the frontend never opens a native popup. Confirmations go through
 * `confirmDialog()` (confirmDialog.svelte.ts), which renders the themed in-app dialog.
 */
import { describe, expect, it } from 'vitest';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
  readdirSync: (path: URL, options: { withFileTypes: true }) => Array<{
    name: string;
    isDirectory: () => boolean;
  }>;
}

const SRC_ROOT = new URL('../', import.meta.url);
const THIS_FILE = 'lib/nativeDialogs.test.ts';

const FORBIDDEN: Array<{ what: string; pattern: RegExp }> = [
  {
    what: 'window.confirm / window.alert / window.prompt',
    pattern: /\b(?:window|globalThis|self)\s*\??\.\s*(?:confirm|alert|prompt)\b/,
  },
  {
    what: 'a bare confirm( / alert( / prompt( call',
    pattern: /(?<![.\w$])(?:confirm|alert|prompt)\s*\(/,
  },
  { what: 'the Tauri dialog plugin', pattern: /plugin-dialog|plugin:dialog/ },
];

async function sourceFiles(): Promise<Array<{ path: string; text: string }>> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  const found: Array<{ path: string; text: string }> = [];
  const walk = (dir: URL, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        walk(new URL(`${entry.name}/`, dir), `${path}/`);
      } else if (/\.(ts|js|svelte|html)$/.test(entry.name) && path !== THIS_FILE) {
        found.push({ path, text: fs.readFileSync(new URL(entry.name, dir), 'utf8') });
      }
    }
  };
  walk(SRC_ROOT, '');
  return found;
}

describe('native popups', () => {
  it('are not used anywhere in src', async () => {
    const files = await sourceFiles();
    expect(files.length).toBeGreaterThan(20);

    const offences: string[] = [];
    for (const file of files) {
      file.text.split('\n').forEach((line, index) => {
        for (const { what, pattern } of FORBIDDEN) {
          if (pattern.test(line)) offences.push(`${file.path}:${index + 1} uses ${what}`);
        }
      });
    }
    // Use confirmDialog() from src/lib/confirmDialog.svelte.ts instead.
    expect(offences).toEqual([]);
  });

  it('would be caught by the patterns above', () => {
    const caught = (line: string) => FORBIDDEN.some(({ pattern }) => pattern.test(line));
    expect(caught('if (window.confirm(`Delete?`)) {')).toBe(true);
    expect(caught('window.alert("done")')).toBe(true);
    expect(caught('const name = window.prompt("Name")')).toBe(true);
    expect(caught('if (confirm("Sure?")) run();')).toBe(true);
    expect(caught("import { ask } from '@tauri-apps/plugin-dialog';")).toBe(true);
    expect(caught('const ok = await confirmDialog({ title });')).toBe(false);
    expect(caught('body.prompt = formPrompt.trim();')).toBe(false);
  });
});
