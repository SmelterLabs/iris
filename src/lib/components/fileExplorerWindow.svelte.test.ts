// @vitest-environment jsdom
/**
 * Virtual windowing and lazy desktop row actions in `FileExplorerTab.svelte`.
 * Verifies small-list bypass, O(viewport) mounted DOM guards for 5,000+ rows,
 * boundary keyboard navigation, scroll preservation, filter virtualization, and phone touch UX.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactRequest } from '../artifacts';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import {
  failedListing,
  type DirEntry,
  type DirListing,
  type FoundEntry,
} from '../fileExplorer';
import type { FileExplorerBackend } from '../fileExplorerIpc';
import { FILE_EXPLORER_VIRTUAL_THRESHOLD } from '../fileExplorerWindow';
import type { RailAttachment, RightRailContext } from '../rightRailTabs';
import type { SessionSummary } from '../types';
import FileExplorerTab from './FileExplorerTab.svelte';

const ROOT = '/workspace/demo-repo';
const SESSION = { id: 'session-1', agentId: 'agent-alpha', cwd: ROOT } as SessionSummary;

let mounted: Record<string, unknown> | null = null;
let clipboard: string[] = [];

function makeFiles(folder: string, count: number, prefix = 'file'): DirEntry[] {
  return Array.from({ length: count }, (_, i) => {
    const name = `${prefix}_${String(i).padStart(4, '0')}.ts`;
    return { name, path: `${folder}/${name}`, kind: 'file', size: 128 + i, hidden: false };
  });
}

function makeFolder(name: string, parent = ROOT): DirEntry {
  return { name, path: `${parent}/${name}`, kind: 'folder', size: null, hidden: false };
}

function makeListing(path: string, entries: DirEntry[]): DirListing {
  return {
    status: 'ok',
    path,
    name: path.split('/').pop() ?? path,
    entries,
    truncated: false,
    local: true,
    reason: null,
  };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

function mockTreeGeometry(tree: HTMLElement, clientHeight = 600, scrollHeight = 120_000) {
  Object.defineProperty(tree, 'clientHeight', { configurable: true, value: clientHeight });
  Object.defineProperty(tree, 'scrollHeight', { configurable: true, value: scrollHeight });
}

function createBackend(
  folders: Record<string, DirListing>,
  found: FoundEntry[] = [],
): FileExplorerBackend {
  return {
    async list(_agentId, path) {
      return folders[path] ?? failedListing('missing', path, '');
    },
    async gitStatus() {
      return { status: 'not_a_repo', entries: [], truncated: false };
    },
    async search() {
      return { ok: true, entries: found, truncated: false, message: null };
    },
    openFolder: async () => {},
  };
}

function renderExplorer(fake: FileExplorerBackend) {
  const attached: RailAttachment[][] = [];
  const openArtifact = vi.fn((_request: ArtifactRequest) => true);
  const props = $state({
    active: true,
    context: {
      session: SESSION,
      sessionIsLocal: true,
      attachToChat: (files: RailAttachment[]) => void attached.push(files),
    } as RightRailContext,
    backend: fake,
    openArtifact,
    filterDelay: 0,
  });
  mounted = mount(FileExplorerTab, { target: document.body, props });
  flushSync();
  return { attached, openArtifact };
}

const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-file-row]'));
const spacers = () => Array.from(document.querySelectorAll<HTMLElement>('[data-files-spacer]'));
const treeEl = () => document.querySelector<HTMLElement>('[data-files-tree]')!;

beforeEach(() => {
  setViewportWidth(1280);
  _resetContextMenuForTest({ desktop: true });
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
  setViewportWidth(1280);
});

describe('FileExplorerTab virtual window', () => {
  it('bypasses virtualization at or below 80 rows with zero spacers and full row actions', async () => {
    const folders = {
      [ROOT]: makeListing(ROOT, makeFiles(ROOT, FILE_EXPLORER_VIRTUAL_THRESHOLD)),
    };
    renderExplorer(createBackend(folders));
    await settle();

    expect(rows()).toHaveLength(FILE_EXPLORER_VIRTUAL_THRESHOLD);
    expect(spacers()).toHaveLength(0);
    // Desktop action buttons remain directly mounted in the unvirtualized path.
    expect(rows()[0].querySelectorAll('[data-file-action]')).toHaveLength(3);
  });

  it('keeps mounted rows and DOM nodes O(viewport) for 5,000+ expanded rows', async () => {
    const folders: Record<string, DirListing> = {
      [ROOT]: makeListing(ROOT, [
        makeFolder('pkg_a'),
        makeFolder('pkg_b'),
        makeFolder('pkg_c'),
        ...makeFiles(ROOT, 18),
      ]),
      [`${ROOT}/pkg_a`]: makeListing(`${ROOT}/pkg_a`, makeFiles(`${ROOT}/pkg_a`, 1_700, 'a')),
      [`${ROOT}/pkg_b`]: makeListing(`${ROOT}/pkg_b`, makeFiles(`${ROOT}/pkg_b`, 1_700, 'b')),
      [`${ROOT}/pkg_c`]: makeListing(`${ROOT}/pkg_c`, makeFiles(`${ROOT}/pkg_c`, 1_700, 'c')),
    };
    renderExplorer(createBackend(folders));
    await settle();

    // Expand pkg_a (1,700 files -> virtualized)
    document.querySelector<HTMLElement>(`[data-path="${ROOT}/pkg_a"]`)!.click();
    await settle();
    // Scroll down to pkg_b and pkg_c to expand them too -> 5,121 logical rows.
    const tree = treeEl();
    mockTreeGeometry(tree, 600, 125_000);
    tree.scrollTop = 1_701 * 24;
    tree.dispatchEvent(new Event('scroll'));
    await settle();
    document.querySelector<HTMLElement>(`[data-path="${ROOT}/pkg_b"]`)!.click();
    await settle();

    tree.scrollTop = 3_402 * 24;
    tree.dispatchEvent(new Event('scroll'));
    await settle();
    document.querySelector<HTMLElement>(`[data-path="${ROOT}/pkg_c"]`)!.click();
    await settle();

    // Count-based guard: 5,121 logical rows must only mount O(viewport + overscan) rows.
    const mountedCount = rows().length;
    expect(mountedCount).toBeGreaterThan(20);
    expect(mountedCount).toBeLessThan(80);
    const domNodes = tree.querySelectorAll('*').length;
    expect(domNodes).toBeLessThan(900);

    // Spacers have aria-hidden=true and account for off-screen rows.
    const topSpacer = tree.querySelector<HTMLElement>('[data-files-spacer="top"]');
    const bottomSpacer = tree.querySelector<HTMLElement>('[data-files-spacer="bottom"]');
    expect(topSpacer?.getAttribute('aria-hidden')).toBe('true');
    expect(bottomSpacer?.getAttribute('aria-hidden')).toBe('true');
    expect(parseInt(topSpacer!.style.height, 10)).toBeGreaterThan(50_000);
    expect(parseInt(bottomSpacer!.style.height, 10)).toBeGreaterThan(20_000);
  });

  it('lazy-mounts desktop hover actions on virtualized rows and keeps phone kebab always mounted', async () => {
    const folders = {
      [ROOT]: makeListing(ROOT, makeFiles(ROOT, 300)),
    };
    const { attached } = renderExplorer(createBackend(folders));
    await settle();

    const first = rows()[0];
    expect(first.querySelector('[data-file-action]')).toBeNull();

    // Hover mounts the action buttons.
    first.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    await settle();
    expect(first.querySelectorAll('[data-file-action]')).toHaveLength(3);

    first.querySelector<HTMLElement>('[data-file-action="attach"]')!.click();
    await settle();
    expect(attached).toHaveLength(1);

    first.querySelector<HTMLElement>('[data-file-action="copy"]')!.click();
    await settle();
    expect(clipboard).toEqual(['file_0000.ts']);

    // Leaving an unselected row unmounts its action buttons.
    const second = rows()[1];
    second.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    await settle();
    expect(second.querySelectorAll('[data-file-action]')).toHaveLength(3);
    second.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
    await settle();
    expect(second.querySelector('[data-file-action]')).toBeNull();

    // On phone/compact viewports, every mounted row always renders its tappable menu button.
    setViewportWidth(390);
    await settle();
    expect(rows()[1].querySelector('[data-file-action="more"]')).not.toBeNull();
  });

  it('navigates across virtualized boundaries with End, ArrowUp, and Home', async () => {
    const folders = {
      [ROOT]: makeListing(ROOT, makeFiles(ROOT, 2_000)),
    };
    renderExplorer(createBackend(folders));
    await settle();

    const tree = treeEl();
    mockTreeGeometry(tree, 600, 2_000 * 24);

    const first = rows()[0];
    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await settle();

    expect(document.activeElement?.getAttribute('data-file-row')).toBe('file_1999.ts');
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');

    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    await settle();
    expect(document.activeElement?.getAttribute('data-file-row')).toBe('file_1998.ts');

    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await settle();
    expect(document.activeElement?.getAttribute('data-file-row')).toBe('file_0000.ts');
    expect(tree.scrollTop).toBe(0);
  });

  it('keeps a valid tab stop and context menu after scrolling far down', async () => {
    const folders = {
      [ROOT]: makeListing(ROOT, makeFiles(ROOT, 1_500)),
    };
    renderExplorer(createBackend(folders));
    await settle();

    // Select row 0 then scroll deep into the tree so row 0 unmounts.
    rows()[0].click();
    await settle();
    const tree = treeEl();
    mockTreeGeometry(tree, 600, 1_500 * 24);
    tree.scrollTop = 24_000;
    tree.dispatchEvent(new Event('scroll'));
    await settle();

    // A mounted row still has tabindex=0 so Tab reaches the tree.
    const tabbable = rows().filter((el) => el.getAttribute('tabindex') === '0');
    expect(tabbable).toHaveLength(1);

    // Right-click menu works on a scrolled virtualized row.
    const targetRow = rows()[5];
    rightClick(targetRow, { x: 40, y: 60 });
    await settle();
    expect(shownMenu()).not.toBeNull();
    expect(menuLabels()).toContain('Copy path');
  });

  it('resets scroll cleanly when collapsing back below the threshold and re-expanding', async () => {
    const folders: Record<string, DirListing> = {
      [ROOT]: makeListing(ROOT, [makeFolder('big'), ...makeFiles(ROOT, 10)]),
      [`${ROOT}/big`]: makeListing(`${ROOT}/big`, makeFiles(`${ROOT}/big`, 1_000, 'item')),
    };
    renderExplorer(createBackend(folders));
    await settle();

    document.querySelector<HTMLElement>(`[data-path="${ROOT}/big"]`)!.click();
    await settle();
    const tree = treeEl();
    mockTreeGeometry(tree, 600, 1_011 * 24);
    tree.scrollTop = 20_000;
    tree.dispatchEvent(new Event('scroll'));
    await settle();
    expect(rows()[0].dataset.fileRow).not.toBe('big');

    // Jump back to top, collapse big -> drops below threshold (11 rows, zero spacers).
    tree.scrollTop = 0;
    tree.dispatchEvent(new Event('scroll'));
    await settle();
    document.querySelector<HTMLElement>(`[data-path="${ROOT}/big"]`)!.click();
    await settle();
    expect(rows()).toHaveLength(11);
    expect(spacers()).toHaveLength(0);

    // Re-expand big -> starts cleanly at row 0 without a stale scroll offset.
    document.querySelector<HTMLElement>(`[data-path="${ROOT}/big"]`)!.click();
    await settle();
    expect(rows()[0].dataset.fileRow).toBe('big');
  });

  it('virtualizes large filter result lists and restores the tree on clear', async () => {
    const found: FoundEntry[] = Array.from({ length: 160 }, (_, i) => ({
      path: `src/match_${String(i).padStart(3, '0')}.ts`,
      name: `match_${String(i).padStart(3, '0')}.ts`,
      kind: 'file',
      size: 64,
      hostPath: `${ROOT}/src/match_${String(i).padStart(3, '0')}.ts`,
    }));
    renderExplorer(createBackend({ [ROOT]: makeListing(ROOT, makeFiles(ROOT, 10)) }, found));
    await settle();

    const input = document.querySelector<HTMLInputElement>('[data-files-filter]')!;
    input.value = 'match';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await new Promise((r) => setTimeout(r, 5));
    await settle();

    expect(rows().length).toBeLessThan(80);
    expect(spacers().length).toBeGreaterThan(0);

    // ArrowDown from filter input focuses first result; End jumps to match_159.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await settle();
    expect(document.activeElement?.getAttribute('data-file-row')).toBe('match_000.ts');
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await settle();
    expect(document.activeElement?.getAttribute('data-file-row')).toBe('match_159.ts');

    // Clearing filter returns to the 10-row unvirtualized tree.
    document.querySelector<HTMLElement>('[aria-label="Clear the filter"]')!.click();
    await settle();
    expect(rows()).toHaveLength(10);
    expect(spacers()).toHaveLength(0);
  });
});
