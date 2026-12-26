// @vitest-environment jsdom
/**
 * The Files tab: where its tree is rooted, lazy expansion, hidden entries, the filter, git
 * dots, the row actions, and the states with nothing to list.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactRequest } from '../artifacts';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { railTabActions } from '../contextMenus/rightRail';
import {
  failedListing,
  type DirEntry,
  type DirListing,
  type DirListingStatus,
  type FoundEntry,
  type GitStatusOutcome,
} from '../fileExplorer';
import type { FileExplorerBackend, FilterOutcome } from '../fileExplorerIpc';
import { railRequests } from '../railRequests.svelte';
import type { RailAttachment, RightRailContext } from '../rightRailTabs';
import type { SessionSummary } from '../types';
import FileExplorerTab from './FileExplorerTab.svelte';

const ROOT = '/workspace/demo-app';
const SESSION = { id: 'session-1', agentId: 'agent-alpha', cwd: ROOT } as SessionSummary;

let mounted: Record<string, unknown> | null = null;
let clipboard: string[] = [];

function file(name: string, folder = ROOT, hidden = false): DirEntry {
  return { name, path: `${folder}/${name}`, kind: 'file', size: 12, hidden };
}

function folder(name: string, parent = ROOT, hidden = false): DirEntry {
  return { name, path: `${parent}/${name}`, kind: 'folder', size: null, hidden };
}

function listing(path: string, entries: DirEntry[], patch: Partial<DirListing> = {}): DirListing {
  return {
    status: 'ok',
    path,
    name: path.split('/').pop() ?? path,
    entries,
    truncated: false,
    local: true,
    reason: null,
    ...patch,
  };
}

/** The invented project every test starts from. */
const PROJECT: Record<string, DirListing> = {
  [ROOT]: listing(ROOT, [
    folder('.git', ROOT, true),
    folder('docs'),
    folder('node_modules', ROOT, true),
    folder('src'),
    file('.gitignore'),
    file('bundle.zip'),
    file('notes.xyz'),
    file('README.md'),
  ]),
  [`${ROOT}/src`]: listing(`${ROOT}/src`, [folder('lib', `${ROOT}/src`), file('app.ts', `${ROOT}/src`)]),
  [`${ROOT}/src/lib`]: listing(`${ROOT}/src/lib`, [file('util.ts', `${ROOT}/src/lib`)]),
  [`${ROOT}/docs`]: listing(`${ROOT}/docs`, []),
};

interface FakeBackend extends FileExplorerBackend {
  listed: string[];
  gitAsked: string[];
  searched: Array<{ root: string; query: string }>;
  opened: string[];
}

function backend(
  folders: Record<string, DirListing> = PROJECT,
  options: {
    git?: GitStatusOutcome;
    found?: FoundEntry[] | FilterOutcome;
    canOpenFolder?: boolean;
  } = {},
): FakeBackend {
  const fake: FakeBackend = {
    listed: [],
    gitAsked: [],
    searched: [],
    opened: [],
    async list(_agentId, path) {
      fake.listed.push(path);
      return folders[path] ?? failedListing('missing', path, '');
    },
    async gitStatus(_agentId, path) {
      fake.gitAsked.push(path);
      return options.git ?? { status: 'not_a_repo', entries: [], truncated: false };
    },
    async search(_agentId, root, query) {
      fake.searched.push({ root, query });
      const found = options.found ?? [];
      return Array.isArray(found) ? { ok: true, entries: found, truncated: false, message: null } : found;
    },
    openFolder:
      options.canOpenFolder === false
        ? null
        : async (_agentId, path) => {
            fake.opened.push(path);
          },
  };
  return fake;
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function render(
  fake: FileExplorerBackend,
  initial: Partial<{ active: boolean; context: RightRailContext }> = {},
) {
  const attached: RailAttachment[][] = [];
  const openArtifact = vi.fn((_request: ArtifactRequest) => true);
  const props = $state({
    active: initial.active ?? true,
    context:
      initial.context ??
      ({
        session: SESSION,
        sessionIsLocal: true,
        attachToChat: (files: RailAttachment[]) => void attached.push(files),
      } as RightRailContext),
    backend: fake,
    openArtifact,
    filterDelay: 0,
  });
  mounted = mount(FileExplorerTab, { target: document.body, props });
  flushSync();
  return { props, attached, openArtifact };
}

const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-file-row]'));
const rowNames = () => rows().map((row) => row.dataset.fileRow);
const row = (name: string) => rows().find((candidate) => candidate.dataset.fileRow === name)!;
const notes = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-files-note]')).map((el) => el.textContent?.trim());
const emptyState = () => document.querySelector<HTMLElement>('[data-files-empty]');
const errorState = () => document.querySelector<HTMLElement>('[data-files-error]');
const notice = () => document.querySelector<HTMLElement>('[data-files-notice]')?.textContent ?? '';
const menuItem = menuItemById;
const one = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

async function click(element: HTMLElement) {
  element.click();
  await settle();
}

async function type(text: string) {
  const input = one<HTMLInputElement>('[data-files-filter]');
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await settle();
}

async function openMenu(name: string) {
  rightClick(row(name), { x: 40, y: 60 });
  await settle();
}

beforeEach(() => {
  _resetContextMenuForTest({ desktop: true });
  railRequests.clear();
  clipboard = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void clipboard.push(text) },
  });
});

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  _resetContextMenuForTest();
  document.body.innerHTML = '';
});

describe('where the tree is rooted', () => {
  it('lists the session folder, one level deep', async () => {
    const fake = backend();
    render(fake);
    await settle();
    expect(fake.listed).toEqual([ROOT]);
    expect(fake.gitAsked).toEqual([ROOT]);
    expect(rowNames()).toEqual(['docs', 'src', '.gitignore', 'bundle.zip', 'notes.xyz', 'README.md']);
    expect(one('[data-files-crumbs]').textContent?.replace(/\s+/g, '')).toBe('/workspace/demo-app');
  });

  it('falls back to the project folder of a session without a folder of its own', async () => {
    const fake = backend();
    render(fake, {
      context: { session: { ...SESSION, cwd: null } as SessionSummary, projectRoot: ROOT },
    });
    await settle();
    expect(fake.listed).toEqual([ROOT]);
    expect(rowNames()).toContain('README.md');
  });

  it('says so when no session is open, and reads nothing', async () => {
    const fake = backend();
    render(fake, { context: { session: null } });
    await settle();
    expect(emptyState()?.dataset.filesEmpty).toBe('no-session');
    expect(fake.listed).toEqual([]);
  });

  it('says so when the session has no folder, and reads nothing', async () => {
    const fake = backend();
    render(fake, { context: { session: { ...SESSION, cwd: null } as SessionSummary } });
    await settle();
    expect(emptyState()?.dataset.filesEmpty).toBe('no-folder');
    expect(emptyState()?.textContent).toContain('no project folder');
    expect(fake.listed).toEqual([]);
  });

  it('re-roots at the folder of the session that is switched to', async () => {
    const other = '/workspace/docs-site';
    const fake = backend({ ...PROJECT, [other]: listing(other, [file('index.md', other)]) });
    const { props } = render(fake);
    await settle();
    await click(row('src'));
    expect(rowNames()).toContain('app.ts');

    props.context = {
      ...props.context,
      session: { ...SESSION, id: 'session-2', cwd: other } as SessionSummary,
    };
    await settle();
    expect(rowNames()).toEqual(['index.md']);
    expect(fake.listed.at(-1)).toBe(other);
    expect(fake.gitAsked.at(-1)).toBe(other);

    // Back in the first session the tree starts collapsed again.
    props.context = { ...props.context, session: SESSION };
    await settle();
    expect(rowNames()).not.toContain('app.ts');
    expect(rowNames()).toContain('README.md');
  });

  it('keeps the tree when another session in the same folder is opened', async () => {
    const fake = backend();
    const { props } = render(fake);
    await settle();
    await click(row('src'));
    const before = fake.listed.length;
    props.context = { ...props.context, session: { ...SESSION, id: 'session-2' } as SessionSummary };
    await settle();
    expect(fake.listed.length).toBe(before);
    expect(rowNames()).toContain('app.ts');
  });

  it('reads nothing while another tab is shown, then loads when it is shown', async () => {
    const fake = backend();
    const { props } = render(fake, { active: false });
    await settle();
    expect(fake.listed).toEqual([]);
    expect(fake.gitAsked).toEqual([]);
    props.active = true;
    await settle();
    expect(fake.listed).toEqual([ROOT]);
    expect(rowNames()).toContain('README.md');
  });

  it('reads what is on screen again when the tab comes back', async () => {
    const fake = backend();
    const { props } = render(fake);
    await settle();
    await click(row('src'));
    fake.listed.length = 0;
    props.active = false;
    await settle();
    expect(fake.listed).toEqual([]);
    props.active = true;
    await settle();
    expect(fake.listed.sort()).toEqual([ROOT, `${ROOT}/src`]);
  });
});

describe('lazy expansion', () => {
  it('asks for a folder only when it is expanded', async () => {
    const fake = backend();
    render(fake);
    await settle();
    expect(fake.listed).toEqual([ROOT]);

    await click(row('src'));
    expect(fake.listed).toEqual([ROOT, `${ROOT}/src`]);
    expect(rowNames()).toEqual([
      'docs', 'src', 'lib', 'app.ts', '.gitignore', 'bundle.zip', 'notes.xyz', 'README.md',
    ]);
    expect(row('src').getAttribute('aria-expanded')).toBe('true');
    expect(row('lib').getAttribute('aria-level')).toBe('2');
    expect(row('lib').getAttribute('aria-expanded')).toBe('false');

    await click(row('lib'));
    expect(fake.listed).toEqual([ROOT, `${ROOT}/src`, `${ROOT}/src/lib`]);
    expect(row('util.ts').getAttribute('aria-level')).toBe('3');
  });

  it('collapses without forgetting, and does not ask again when expanded once more', async () => {
    const fake = backend();
    render(fake);
    await settle();
    await click(row('src'));
    await click(row('src'));
    expect(rowNames()).not.toContain('app.ts');
    expect(row('src').getAttribute('aria-expanded')).toBe('false');
    await click(row('src'));
    expect(rowNames()).toContain('app.ts');
    expect(fake.listed.filter((path) => path === `${ROOT}/src`)).toHaveLength(1);
  });

  it('shows a loading line until a folder answers', async () => {
    let answer: (value: DirListing) => void = () => {};
    const fake = backend();
    const list = fake.list;
    fake.list = (agentId, path) =>
      path === `${ROOT}/src`
        ? new Promise<DirListing>((resolve) => {
            fake.listed.push(path);
            answer = resolve;
          })
        : list(agentId, path);
    render(fake);
    await settle();
    await click(row('src'));
    expect(notes()).toEqual(['Loading…']);
    answer(PROJECT[`${ROOT}/src`]);
    await settle();
    expect(notes()).toEqual([]);
    expect(rowNames()).toContain('app.ts');
  });

  it('expands and collapses with the arrow keys', async () => {
    const fake = backend();
    render(fake);
    await settle();
    const press = async (name: string, key: string) => {
      row(name).focus();
      row(name).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await settle();
    };
    await press('src', 'ArrowRight');
    expect(rowNames()).toContain('app.ts');
    await press('src', 'ArrowDown');
    expect(document.activeElement).toBe(row('lib'));
    await press('src', 'ArrowLeft');
    expect(rowNames()).not.toContain('app.ts');
  });

  it('says that an expanded folder is empty', async () => {
    render(backend());
    await settle();
    await click(row('docs'));
    expect(notes()).toEqual(['Empty folder']);
  });

  it('shows why a folder could not be read under its row, and reads it again on request', async () => {
    const folders = { ...PROJECT };
    delete folders[`${ROOT}/src`];
    const fake = backend(folders);
    render(fake);
    await settle();
    await click(row('src'));
    expect(notes()).toEqual(['Folder not found Try again']);
    expect(rowNames()).toContain('README.md');

    folders[`${ROOT}/src`] = PROJECT[`${ROOT}/src`];
    await click(one('.iris-file-note-retry'));
    expect(notes()).toEqual([]);
    expect(rowNames()).toContain('app.ts');
  });

  it('says when a folder holds more than is listed', async () => {
    render(backend({ [ROOT]: listing(ROOT, [file('a.txt'), file('b.txt')], { truncated: true }) }));
    await settle();
    expect(document.body.textContent).toContain('Only the first 2 items are listed.');
  });
});

describe('hidden and ignored entries', () => {
  it('hides them by default and lists them when asked', async () => {
    render(backend());
    await settle();
    expect(rowNames()).not.toContain('node_modules');
    expect(rowNames()).not.toContain('.git');
    // Dot files that are not on the ignore list are ordinary files.
    expect(rowNames()).toContain('.gitignore');

    const toggle = one<HTMLButtonElement>('[data-files-hidden-toggle]');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(rowNames().slice(0, 4)).toEqual(['.git', 'docs', 'node_modules', 'src']);
    expect(row('node_modules').dataset.hidden).toBe('true');

    await click(toggle);
    expect(rowNames()).not.toContain('node_modules');
  });

  it('hides an ignored name even when the host did not mark it', async () => {
    render(backend({ [ROOT]: listing(ROOT, [folder('target'), folder('__pycache__'), file('main.rs')]) }));
    await settle();
    expect(rowNames()).toEqual(['main.rs']);
  });

  it('offers to show hidden items in a folder that holds nothing else', async () => {
    render(backend({ [ROOT]: listing(ROOT, [folder('.git', ROOT, true)]) }));
    await settle();
    expect(emptyState()?.dataset.filesEmpty).toBe('hidden-only');
    await click(Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Show hidden items')!);
    expect(rowNames()).toEqual(['.git']);
  });
});

describe('filter', () => {
  const found: FoundEntry[] = [
    { path: 'src/lib/util.ts', name: 'util.ts', kind: 'file', size: 42, hostPath: `${ROOT}/src/lib/util.ts` },
    { path: 'src/utils', name: 'utils', kind: 'folder', size: null, hostPath: `${ROOT}/src/utils` },
  ];

  it('searches the whole folder by name and lists the matches flat', async () => {
    const fake = backend(PROJECT, { found });
    render(fake);
    await settle();
    await type('  util ');
    expect(fake.searched).toEqual([{ root: ROOT, query: 'util' }]);
    expect(rowNames()).toEqual(['util.ts', 'utils']);
    expect(row('util.ts').textContent).toContain('src/lib');
    // Nothing was listed to find them: the folders in between were never expanded.
    expect(fake.listed).toEqual([ROOT]);
  });

  it('returns to the tree, as it was, when the filter is cleared', async () => {
    const fake = backend(PROJECT, { found });
    render(fake);
    await settle();
    await click(row('src'));
    await type('util');
    expect(rowNames()).toEqual(['util.ts', 'utils']);
    await click(one('[aria-label="Clear the filter"]'));
    expect(one<HTMLInputElement>('[data-files-filter]').value).toBe('');
    expect(rowNames()).toContain('app.ts');
    expect(rowNames()).toContain('README.md');
  });

  it('searches once for the text that was typed last', async () => {
    const fake = backend(PROJECT, { found });
    render(fake);
    await settle();
    const input = one<HTMLInputElement>('[data-files-filter]');
    for (const text of ['u', 'ut', 'uti']) {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    await settle();
    expect(fake.searched).toEqual([{ root: ROOT, query: 'uti' }]);
  });

  /** A project whose searches take until they are answered here, oldest first. */
  function slowProject() {
    const fake = backend(PROJECT);
    const waiting: Array<() => void> = [];
    fake.search = (_agentId, root, query) => {
      fake.searched.push({ root, query });
      const entries = [{ ...found[0], path: `src/${query}.ts`, name: `${query}.ts` }];
      return new Promise((resolve) => {
        waiting.push(() => resolve({ ok: true, entries, truncated: false, message: null }));
      });
    };
    return {
      fake,
      texts: () => fake.searched.map((search) => search.query),
      async answer() {
        waiting.shift()!();
        await settle();
      },
    };
  }

  it('runs one search at a time, and then the one for the text typed last', async () => {
    const { fake, texts, answer } = slowProject();
    render(fake);
    await settle();
    for (const text of ['u', 'ut', 'uti', 'util']) await type(text);
    expect(texts()).toEqual(['u']);
    await answer();
    expect(texts()).toEqual(['u', 'util']);
    expect(rowNames(), 'an answer for older text is not shown').toEqual([]);
    await answer();
    expect(rowNames()).toEqual(['util.ts']);
    expect(texts()).toEqual(['u', 'util']);
  });

  it('starts no other search when the filter was cleared meanwhile', async () => {
    const { fake, texts, answer } = slowProject();
    render(fake);
    await settle();
    await type('u');
    await type('ut');
    await click(one('[aria-label="Clear the filter"]'));
    await answer();
    expect(texts()).toEqual(['u']);
    expect(rowNames()).toContain('README.md');
    await type('docs');
    await answer();
    expect(rowNames()).toEqual(['docs.ts']);
  });

  it('does not wait for a search in the folder of another session', async () => {
    const { fake, texts, answer } = slowProject();
    const { props } = render(fake);
    await settle();
    await type('u');
    props.context = { ...props.context, session: { ...SESSION, id: 'other', cwd: `${ROOT}/src` } } as RightRailContext;
    await settle();
    await type('ut');
    expect(texts()).toEqual(['u', 'ut']);
    await answer();
    expect(rowNames()).toEqual([]);
    await answer();
    expect(rowNames()).toEqual(['ut.ts']);
  });

  it('says when nothing matches', async () => {
    render(backend(PROJECT, { found: [] }));
    await settle();
    await type('zebra');
    expect(emptyState()?.dataset.filesEmpty).toBe('no-match');
    expect(emptyState()?.textContent).toContain('zebra');
    expect(rows()).toEqual([]);
  });

  it('says why a folder could not be searched', async () => {
    render(
      backend(PROJECT, {
        found: { ok: false, entries: [], truncated: false, message: 'The host did not answer.' },
      }),
    );
    await settle();
    await type('util');
    expect(one('[data-files-filter-error]').textContent).toContain('The host did not answer.');
  });

  it('opens a matching file and copies its path below the root', async () => {
    const { openArtifact } = render(backend(PROJECT, { found }));
    await settle();
    await type('util');
    await click(row('util.ts'));
    expect(openArtifact).toHaveBeenCalledWith({
      path: `${ROOT}/src/lib/util.ts`,
      agentId: 'agent-alpha',
      base: null,
    });
    await click(row('util.ts').querySelector<HTMLElement>('[data-file-action="copy"]')!);
    expect(clipboard).toEqual(['src/lib/util.ts']);
  });

  it('shows a matching folder on its own when it is clicked', async () => {
    const utils = `${ROOT}/src/utils`;
    const fake = backend({ ...PROJECT, [utils]: listing(utils, [file('format.ts', utils)]) }, { found });
    render(fake);
    await settle();
    await type('util');
    await click(row('utils'));
    expect(one<HTMLInputElement>('[data-files-filter]').value).toBe('');
    expect(rowNames()).toEqual(['format.ts']);
    await click(one('[data-files-home]'));
    expect(rowNames()).toContain('README.md');
  });
});

describe('git status', () => {
  const git: GitStatusOutcome = {
    status: 'ok',
    truncated: false,
    entries: [
      { path: 'src/app.ts', status: 'modified', dir: false },
      { path: 'src/lib/util.ts', status: 'added', dir: false },
      { path: 'notes.xyz', status: 'untracked', dir: false },
    ],
  };
  const dot = (name: string) => row(name).querySelector<HTMLElement>('[data-git-dot]');

  it('marks changed files and the folders that contain them', async () => {
    render(backend(PROJECT, { git }));
    await settle();
    await click(row('src'));
    await click(row('lib'));
    expect(dot('app.ts')?.dataset.gitDot).toBe('modified');
    expect(dot('app.ts')?.getAttribute('aria-label')).toBe('Modified');
    expect(dot('util.ts')?.dataset.gitDot).toBe('added');
    expect(dot('notes.xyz')?.dataset.gitDot).toBe('untracked');
    expect(dot('src')?.dataset.gitDot).toBe('modified');
    expect(dot('src')?.getAttribute('aria-label')).toBe('Contains modified files');
    expect(dot('lib')?.dataset.gitDot).toBe('added');
    expect(dot('README.md')).toBeNull();
    expect(dot('docs')).toBeNull();
  });

  it('colours the dots with theme classes only', async () => {
    render(backend(PROJECT, { git }));
    await settle();
    expect(dot('notes.xyz')?.className).toBe('iris-file-dot iris-file-dot-untracked');
    expect(dot('notes.xyz')?.getAttribute('style')).toBeNull();
  });

  it('shows no dots outside a repository', async () => {
    render(backend());
    await settle();
    expect(document.querySelector('[data-git-dot]')).toBeNull();
  });
});

describe('row actions', () => {
  it('opens a file with a viewer in Artifacts on a click', async () => {
    const { openArtifact } = render(backend());
    await settle();
    await click(row('README.md'));
    expect(openArtifact).toHaveBeenCalledTimes(1);
    expect(openArtifact).toHaveBeenCalledWith({ path: `${ROOT}/README.md`, agentId: 'agent-alpha', base: null });
    expect(row('README.md').getAttribute('aria-selected')).toBe('true');
  });

  it('only selects a file of an unknown kind on a click, and still offers to open it', async () => {
    const { openArtifact } = render(backend());
    await settle();
    await click(row('notes.xyz'));
    expect(openArtifact).not.toHaveBeenCalled();
    expect(row('notes.xyz').getAttribute('aria-selected')).toBe('true');
    await click(row('notes.xyz').querySelector<HTMLElement>('[data-file-action="open"]')!);
    expect(openArtifact).toHaveBeenCalledWith({ path: `${ROOT}/notes.xyz`, agentId: 'agent-alpha', base: null });
  });

  it('does not offer to open a file Iris has no viewer for', async () => {
    const { openArtifact } = render(backend());
    await settle();
    expect(row('bundle.zip').querySelector('[data-file-action="open"]')).toBeNull();
    await click(row('bundle.zip'));
    expect(openArtifact).not.toHaveBeenCalled();
    await openMenu('bundle.zip');
    expect(menuItem('open')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('attaches a file to the chat without opening it', async () => {
    const { attached, openArtifact } = render(backend());
    await settle();
    await click(row('src'));
    await click(row('app.ts').querySelector<HTMLElement>('[data-file-action="attach"]')!);
    expect(attached).toEqual([
      [{ path: 'src/app.ts', name: 'app.ts', kind: 'file', size: 12, hostPath: `${ROOT}/src/app.ts` }],
    ]);
    expect(openArtifact).not.toHaveBeenCalled();
    expect(notice()).toBe('Attached app.ts to the chat');
  });

  it('attaches a folder as a reference to it', async () => {
    const { attached } = render(backend());
    await settle();
    await openMenu('src');
    await click(menuItem('attach')!);
    expect(attached).toEqual([
      [{ path: 'src', name: 'src', kind: 'folder', size: null, hostPath: `${ROOT}/src` }],
    ]);
    // Attaching from the menu does not expand the folder.
    expect(rowNames()).not.toContain('app.ts');
  });

  it('cannot attach while no chat is on screen', async () => {
    render(backend(), { context: { session: SESSION, sessionIsLocal: true } });
    await settle();
    expect(row('README.md').querySelector<HTMLButtonElement>('[data-file-action="attach"]')?.disabled).toBe(true);
    await openMenu('README.md');
    expect(menuItem('attach')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('copies the relative or the full path', async () => {
    render(backend());
    await settle();
    await click(row('src'));
    await click(row('app.ts').querySelector<HTMLElement>('[data-file-action="copy"]')!);
    expect(clipboard).toEqual(['src/app.ts']);
    expect(notice()).toBe('Copied the relative path');

    await openMenu('app.ts');
    await click(menuItem('copy-absolute')!);
    expect(clipboard).toEqual(['src/app.ts', `${ROOT}/src/app.ts`]);
    expect(notice()).toBe('Copied the full path');

    await openMenu('app.ts');
    await click(menuItem('copy-relative')!);
    expect(clipboard.at(-1)).toBe('src/app.ts');
  });

  it('shows the shared menu with every action of a file and closes it on Escape', async () => {
    const { openArtifact } = render(backend());
    await settle();
    await openMenu('README.md');
    expect(shownMenu()!.getAttribute('aria-label')).toBe('Actions for README.md');
    expect(menuLabels()).toEqual([
      'Open in Artifacts',
      'Attach to chat',
      '—',
      'Copy path',
      'Copy relative path',
      '—',
      'Reveal in file manager',
    ]);
    // The row that was right-clicked is the selected one.
    expect(row('README.md').getAttribute('aria-selected')).toBe('true');
    // The tab keeps no menu of its own beside the shared one.
    expect(document.querySelector('[data-files-menu]')).toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(shownMenu()).toBeNull();

    await openMenu('README.md');
    await click(menuItem('open')!);
    expect(openArtifact).toHaveBeenCalledTimes(1);
    expect(shownMenu()).toBeNull();
  });

  it('offers folder actions in the menu of a folder', async () => {
    const fake = backend();
    render(fake);
    await settle();
    await openMenu('src');
    expect(menuItem('open')).toBeNull();
    expect(menuLabels()).toEqual([
      'Attach to chat',
      '—',
      'Copy path',
      'Copy relative path',
      '—',
      'Show only this folder',
      'Reveal in file manager',
    ]);
    await click(menuItem('reveal')!);
    expect(fake.opened).toEqual([`${ROOT}/src`]);

    await openMenu('src');
    await click(menuItem('browse')!);
    expect(rowNames()).toEqual(['lib', 'app.ts']);
    expect(one('[data-files-crumbs]').textContent).toContain('src');
  });

  it("reveals a file's own folder in the file manager", async () => {
    const fake = backend();
    render(fake);
    await settle();
    await click(row('src'));
    await openMenu('app.ts');
    await click(menuItem('reveal')!);
    expect(fake.opened).toEqual([`${ROOT}/src`]);
  });

  it('shows Reveal disabled, with the reason, for a folder on another computer', async () => {
    render(backend(), { context: { session: SESSION, sessionIsLocal: false } });
    await settle();
    await openMenu('src');
    expect(menuItem('reveal')?.getAttribute('aria-disabled')).toBe('true');
    expect(menuItem('reveal')?.title).toBe('This folder is on another computer');
  });

  it('opens the menu of the focused row from the keyboard', async () => {
    render(backend());
    await settle();
    row('README.md').focus();
    row('README.md').dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(shownMenu()!.getAttribute('aria-label')).toBe('Actions for README.md');
  });

  it('offers no Rename or Delete: the tab does not change files', async () => {
    render(backend());
    await settle();
    await openMenu('README.md');
    expect(menuItem('rename')).toBeNull();
    expect(menuItem('delete')).toBeNull();
  });
});

describe('requests from outside the tab', () => {
  it('shows a folder it was asked for, once', async () => {
    const fake = backend();
    railRequests.showFolderInFiles(`${ROOT}/src`);
    render(fake);
    await settle();
    expect(rowNames()).toEqual(['lib', 'app.ts']);
    expect(railRequests.filesFolder).toBeNull();
    // Going back to the session's folder is not undone by the request that was taken.
    await click(one('[data-files-home]'));
    expect(rowNames()).toContain('README.md');
  });

  it('offers Reload in the header of its tab while it is mounted', async () => {
    const fake = backend();
    render(fake);
    await settle();
    const reload = railTabActions('files')?.reload;
    expect(reload).toBeTruthy();
    fake.listed.length = 0;
    await reload!.run();
    await settle();
    expect(fake.listed).toEqual([ROOT]);
    unmount(mounted!);
    mounted = null;
    expect(railTabActions('files')).toBeNull();
  });
});

describe('header', () => {
  it('reads the root and every expanded folder again on Refresh', async () => {
    const fake = backend();
    render(fake);
    await settle();
    await click(row('src'));
    fake.listed.length = 0;
    fake.gitAsked.length = 0;
    await click(one('[data-files-refresh]'));
    expect(fake.listed.sort()).toEqual([ROOT, `${ROOT}/src`]);
    expect(fake.gitAsked).toEqual([ROOT]);
    expect(rowNames()).toContain('app.ts');
  });

  it('shows a file that appeared since the last read after Refresh', async () => {
    const folders = { ...PROJECT };
    render(backend(folders));
    await settle();
    folders[ROOT] = listing(ROOT, [...PROJECT[ROOT].entries, file('zz-new.md')]);
    await click(one('[data-files-refresh]'));
    expect(rowNames()).toContain('zz-new.md');
  });

  it('opens the folder on screen in the file manager', async () => {
    const fake = backend();
    render(fake);
    await settle();
    await click(one('[data-files-reveal]'));
    expect(fake.opened).toEqual([ROOT]);
  });

  it('cannot open the file manager for a folder on another computer, and says why', async () => {
    const fake = backend();
    render(fake, { context: { session: SESSION, sessionIsLocal: false } });
    await settle();
    const reveal = one<HTMLButtonElement>('[data-files-reveal]');
    expect(reveal.disabled).toBe(true);
    expect(reveal.title).toBe('This folder is on another computer');
  });

  it('cannot open the file manager where Iris runs in a browser', async () => {
    render(backend(PROJECT, { canOpenFolder: false }));
    await settle();
    const reveal = one<HTMLButtonElement>('[data-files-reveal]');
    expect(reveal.disabled).toBe(true);
    expect(reveal.title).toContain('desktop app');
  });

  it('folds the folders above the last three of a long path into one button', async () => {
    const deep = '/srv/data/workspace/team/demo-app';
    const fake = backend({
      [deep]: listing(deep, [file('README.md', deep)]),
      '/srv/data': listing('/srv/data', [folder('workspace', '/srv/data')]),
    });
    render(fake, { context: { session: { ...SESSION, cwd: deep } as SessionSummary } });
    await settle();
    const bar = one('[data-files-crumbs]');
    expect(bar.textContent?.replace(/\s+/g, '')).toBe('…/workspace/team/demo-app');
    expect(bar.title).toBe(deep);
    await click(one('[data-files-crumb-folded]'));
    expect(rowNames()).toEqual(['workspace']);
    expect(document.querySelector('[data-files-crumb-folded]')).toBeNull();
  });

  it('browses a folder above the session folder from the path bar, and back', async () => {
    const fake = backend({ ...PROJECT, '/workspace': listing('/workspace', [folder('demo-app', '/workspace')]) });
    render(fake);
    await settle();
    expect(document.querySelector('[data-files-home]')).toBeNull();
    await click(Array.from(document.querySelectorAll<HTMLButtonElement>('.iris-file-crumb')).find(
      (crumb) => crumb.textContent?.trim() === 'workspace',
    )!);
    expect(rowNames()).toEqual(['demo-app']);
    await click(one('[data-files-home]'));
    expect(rowNames()).toContain('README.md');
    expect(document.querySelector('[data-files-home]')).toBeNull();
  });
});

describe('states with nothing to list', () => {
  const failing = (status: Exclude<DirListingStatus, 'ok'>, reason = '') =>
    backend({ [ROOT]: failedListing(status, ROOT, reason) });

  it('says that the root folder is empty', async () => {
    render(backend({ [ROOT]: listing(ROOT, []) }));
    await settle();
    expect(emptyState()?.dataset.filesEmpty).toBe('empty');
    expect(emptyState()?.textContent).toContain('This folder is empty');
  });

  it('shows a loading state until the root answers', async () => {
    const fake = backend();
    fake.list = () => new Promise<DirListing>(() => {});
    render(fake);
    await settle();
    expect(document.querySelector('[data-files-loading]')).not.toBeNull();
    expect(rows()).toEqual([]);
  });

  it('explains the optional plugin when a remote host cannot list files', async () => {
    render(failing('no_bridge'), { context: { session: SESSION, sessionIsLocal: false } });
    await settle();
    expect(errorState()?.dataset.filesError).toBe('no_bridge');
    expect(errorState()?.textContent).toContain('This host cannot list files yet');
    expect(errorState()?.textContent).toContain('iris-gateway-bridge');
  });

  it('shows a missing folder with its path and reads it again on request', async () => {
    const folders: Record<string, DirListing> = { [ROOT]: failedListing('missing', ROOT, '') };
    const fake = backend(folders);
    render(fake);
    await settle();
    expect(errorState()?.dataset.filesError).toBe('missing');
    expect(errorState()?.textContent).toContain('Folder not found');
    expect(errorState()?.textContent).toContain(ROOT);

    folders[ROOT] = PROJECT[ROOT];
    fake.gitAsked.length = 0;
    await click(one('[data-files-retry]'));
    expect(errorState()).toBeNull();
    expect(rowNames()).toContain('README.md');
    // The git status failed with the folder, so it is asked for again with it.
    expect(fake.gitAsked).toEqual([ROOT]);
  });

  it('offers no retry for a folder Iris refuses to list', async () => {
    render(failing('denied', 'Iris does not list folders that usually hold passwords or keys.'));
    await settle();
    expect(errorState()?.textContent).toContain('passwords or keys');
    expect(document.querySelector('[data-files-retry]')).toBeNull();
  });

  it('says when the host cannot be reached', async () => {
    render(failing('unreachable'));
    await settle();
    expect(errorState()?.textContent).toContain('Host not reachable');
    expect(document.querySelector('[data-files-retry]')).not.toBeNull();
  });
});

describe('on a phone', () => {
  function setWidth(width: number) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    window.dispatchEvent(new Event('resize'));
    flushSync();
  }
  beforeEach(() => setWidth(390));
  afterEach(() => setWidth(1024));

  const more = (name: string) => row(name).querySelector<HTMLButtonElement>('[data-file-action="more"]')!;

  it('gives every row one button, which opens its menu', async () => {
    render(backend());
    await settle();
    expect(row('README.md').querySelectorAll('button')).toHaveLength(1);
    await click(more('README.md'));
    expect(shownMenu()!.getAttribute('aria-label')).toBe('Actions for README.md');
    expect(menuLabels()).toContain('Copy path');
  });

  it('opens the menu of a folder without opening the folder', async () => {
    const fake = backend();
    render(fake);
    await settle();
    await click(more('src'));
    expect(shownMenu()).not.toBeNull();
    expect(fake.listed).toEqual([ROOT]);
  });

  it('leaves the file manager out where Iris cannot open one', async () => {
    render(backend(PROJECT, { canOpenFolder: false }));
    await settle();
    expect(document.querySelector('[data-files-reveal]')).toBeNull();
    await click(more('src'));
    expect(menuItem('reveal')).toBeFalsy();
    expect(menuLabels()).toContain('Show only this folder');
  });
});
