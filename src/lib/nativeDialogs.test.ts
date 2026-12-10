/**
 * Guard: the frontend never opens a native popup. Confirmations go through
 * `confirmDialog()` (confirmDialog.svelte.ts), which renders the themed in-app dialog.
 *
 * The native dialogs Iris does open are the system folder picker and the system file picker for
 * attachments, which have no in-app equivalent for this computer's disk. Each is loaded in a
 * single file, and only the plugin's `open` function; its message popups stay forbidden there too.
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
/** The only files that may load the Tauri dialog plugin: the folder picker and the file picker. */
const FOLDER_PICKER_FILE = 'lib/projectFolderIpc.ts';
const FILE_PICKER_FILE = 'lib/attachmentsIpc.ts';
const PICKER_FILES = new Set([FOLDER_PICKER_FILE, FILE_PICKER_FILE]);
const DIALOG_PLUGIN = /plugin-dialog|plugin:dialog/;
/** The plugin's popups: none of these may be named on a line that loads the plugin. */
const DIALOG_PLUGIN_POPUP = /\b(?:ask|confirm|message|save)\b/;

/** True for a picker's own use of the plugin: one of the two files, and `open` only. */
function isFolderPickerUse(path: string, line: string): boolean {
  return PICKER_FILES.has(path) &&/\bopen\b/.test(line) && !DIALOG_PLUGIN_POPUP.test(line);
}

const FORBIDDEN: Array<{ what: string; pattern: RegExp }> = [
  {
    what: 'window.confirm / window.alert / window.prompt',
    pattern: /\b(?:window|globalThis|self)\s*\??\.\s*(?:confirm|alert|prompt)\b/,
  },
  {
    what: 'a bare confirm( / alert( / prompt( call',
    pattern: /(?<![.\w$])(?:confirm|alert|prompt)\s*\(/,
  },
  { what: 'the Tauri dialog plugin', pattern: DIALOG_PLUGIN },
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
          if (!pattern.test(line)) continue;
          if (pattern === DIALOG_PLUGIN && isFolderPickerUse(file.path, line)) continue;
          offences.push(`${file.path}:${index + 1} uses ${what}`);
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

  it('allows the dialog plugin only for the folder picker and the file picker', () => {
    const picker = "const { open } = await import('@tauri-apps/plugin-dialog');";
    expect(isFolderPickerUse(FOLDER_PICKER_FILE, picker)).toBe(true);
    expect(isFolderPickerUse(FILE_PICKER_FILE, picker)).toBe(true);
    // Any other file, and any of the plugin's popups in the picker's file, is still an offence.
    expect(isFolderPickerUse('lib/components/SessionSidebar.svelte', picker)).toBe(false);
    for (const popup of ['ask', 'confirm', 'message', 'save']) {
      const line = `const { open, ${popup} } = await import('@tauri-apps/plugin-dialog');`;
      expect(isFolderPickerUse(FOLDER_PICKER_FILE, line), popup).toBe(false);
      expect(isFolderPickerUse(FILE_PICKER_FILE, line), popup).toBe(false);
    }
    expect(isFolderPickerUse(FOLDER_PICKER_FILE, "import '@tauri-apps/plugin-dialog';")).toBe(false);
  });
});
