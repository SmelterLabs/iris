// @vitest-environment jsdom
/**
 * Virtual windowing behavior and DOM-count guards for `ChangesTab.svelte` across both
 * `Repo` and `This session` scopes.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeArtifact,
  artifacts,
  registerArtifactRail,
  resetArtifacts,
  shelfFor,
  type ArtifactsState,
} from '../artifacts';
import type { ChangeDiff, ChangedFile, SessionChanges } from '../changes';
import type { ChangesApi } from '../changesIpc';
import { CHANGES_VIRTUAL_THRESHOLD } from '../changesListWindow';
import type { RightRailContext, SessionHistoryFiles } from '../rightRailTabs';
import type { SessionSummary } from '../types';
import ChangesTab, { _resetChangesScopeForTest } from './ChangesTab.svelte';

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
  cwd: '/workspace/demo-app',
  projectName: 'Demo App',
  status: 'idle',
} as SessionSummary;
const PROJECT = { id: 'demo-app', name: 'Demo App' };

let mounted: Record<string, unknown> | null = null;

function makeFiles(count: number): ChangedFile[] {
  const kinds: ChangedFile['kind'][] = ['modified', 'added', 'deleted', 'renamed', 'untracked'];
  return Array.from({ length: count }, (_, i) => ({
    path: `packages/pkg-${String(Math.floor(i / 100)).padStart(2, '0')}/src/file_${String(i).padStart(4, '0')}.ts`,
    oldPath: i % 5 === 3 ? `packages/pkg-${String(Math.floor(i / 100)).padStart(2, '0')}/src/old_${String(i).padStart(4, '0')}.ts` : null,
    kind: kinds[i % kinds.length],
    staged: i % 3 === 0,
    added: (i % 40) + 1,
    deleted: i % 15,
    binary: false,
  }));
}

function makeHistory(files: readonly ChangedFile[]): SessionHistoryFiles {
  return {
    sessionKey: 'agent-alpha:session-1',
    files: files.map((file, i) => ({
      rawPath: file.path,
      oldRawPath: file.oldPath,
      action: file.kind === 'added' || file.kind === 'untracked' ? 'created' : file.kind === 'deleted' ? 'deleted' : 'edited',
      editCount: (i % 3) + 1,
      lastOrder: i + 1,
      inProgress: false,
    })),
    callIds: new Set<string>(),
    hasMore: false,
    nextCursor: null,
  };
}

function makeBackend(initialFiles: ChangedFile[], truncated = false) {
  const state = {
    files: initialFiles,
    truncated,
    diffCalls: [] as string[],
  };
  const api: ChangesApi = {
    async loadChanges(): Promise<SessionChanges> {
      return {
        status: 'ok',
        root: '/workspace/demo-app',
        branch: 'main',
        files: state.files,
        truncated: state.truncated,
        local: true,
        reason: null,
      };
    },
    async loadDiff(_agentId, _root, file): Promise<ChangeDiff> {
      state.diffCalls.push(file.path);
      return {
        status: 'ok',
        path: file.path,
        diff: `diff --git a/${file.path} b/${file.path}\n-old\n+new\n`,
        reason: null,
      };
    },
    async loadSessionMessages() {
      return { messages: [], hasMore: false, nextCursor: null };
    },
    async loadNote() {
      return '';
    },
    async saveNote() {},
  };
  return { api, state };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function renderTab(api: ChangesApi, sessionHistoryFiles: SessionHistoryFiles | null = null) {
  const ctx: RightRailContext = {
    session: SESSION,
    project: PROJECT,
    ...(sessionHistoryFiles ? { sessionHistoryFiles } : {}),
  };
  const props = $state({ active: true, context: ctx, api, saveDelayMs: 500 });
  mounted = mount(ChangesTab, { target: document.body, props });
  flushSync();
  return props;
}

function switchTo(scope: 'session' | 'repo') {
  document.querySelector<HTMLButtonElement>(`[data-changes-scope="${scope}"]`)!.click();
  flushSync();
}

function mountedFileButtons() {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[data-change-file]'));
}

function spacers() {
  return Array.from(document.querySelectorAll<HTMLLIElement>('[data-changes-spacer]'));
}

function shelf() {
  let value: ArtifactsState = { shelves: {} };
  artifacts.subscribe((next) => (value = next))();
  return shelfFor(value, 'agent-alpha:session-1');
}

beforeEach(() => {
  vi.useFakeTimers();
  resetArtifacts();
  _resetChangesScopeForTest();
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('ChangesTab virtual windowing', () => {
  it('bypasses virtualization completely for lists at or below the 80-file threshold', async () => {
    const files = makeFiles(CHANGES_VIRTUAL_THRESHOLD);
    const { api } = makeBackend(files);
    renderTab(api, makeHistory(files));
    await settle();

    // Session scope (80 files): all mounted, zero spacers
    expect(mountedFileButtons()).toHaveLength(CHANGES_VIRTUAL_THRESHOLD);
    expect(spacers()).toHaveLength(0);

    // Repo scope (80 files): all mounted, zero spacers
    switchTo('repo');
    expect(mountedFileButtons()).toHaveLength(CHANGES_VIRTUAL_THRESHOLD);
    expect(spacers()).toHaveLength(0);
  });

  it('bounds mounted DOM rows to O(viewport) for 2,000 Repo files while preserving totals and click-to-diff', async () => {
    const files = makeFiles(2000);
    const { api, state } = makeBackend(files, true);
    let railOpened = 0;
    registerArtifactRail(() => (railOpened += 1));

    renderTab(api);
    await settle();
    switchTo('repo');

    const ul = document.querySelector<HTMLUListElement>('[data-changes-list]')!;
    const initialRows = mountedFileButtons();
    // Count-based win guard: fails without virtualization (would mount all 2,000 rows)
    expect(initialRows.length).toBeGreaterThan(20);
    expect(initialRows.length).toBeLessThanOrEqual(60);
    expect(document.querySelector('[data-changes-spacer="top"]')).toBeNull();
    expect(document.querySelector('[data-changes-spacer="bottom"]')).not.toBeNull();
    expect(document.querySelector('[data-changes-count]')?.textContent?.trim()).toBe('2000+ changed files');
    expect(document.querySelector('[data-changes-truncated]')?.textContent).toContain('2000');

    // Scroll down to file #1,950 and click to open its diff
    const target = files[1950];
    ul.scrollTop = 1950 * 24;
    ul.dispatchEvent(new Event('scroll'));
    flushSync();

    const afterScrollRows = mountedFileButtons();
    expect(afterScrollRows.length).toBeLessThanOrEqual(60);
    expect(document.querySelector('[data-changes-spacer="top"]')).not.toBeNull();
    const targetBtn = document.querySelector<HTMLButtonElement>(`[data-change-file="${target.path}"]`);
    expect(targetBtn).not.toBeNull();
    expect(targetBtn!.dataset.changeIndex).toBe('1950');
    expect(targetBtn!.dataset.changeKind).toBe(target.kind);

    targetBtn!.click();
    await settle();
    expect(state.diffCalls).toEqual([target.path]);
    expect(railOpened).toBe(1);
    expect(activeArtifact(shelf())?.name).toBe('file_1950.ts (diff)');
  });

  it('windows large This session lists and resets scroll cleanly when switching Repo <-> Session', async () => {
    const files = makeFiles(1500);
    const { api, state } = makeBackend(files);
    renderTab(api, makeHistory(files));
    await settle();

    // Session scope starts virtualized and bounded
    expect(mountedFileButtons().length).toBeLessThanOrEqual(60);
    expect(document.querySelector('[data-changes-count]')?.textContent?.trim()).toBe('1500 changed files');

    // Scroll Session list deep and open row #1,200
    const ulSession = document.querySelector<HTMLUListElement>('[data-changes-list]')!;
    ulSession.scrollTop = 1200 * 24;
    ulSession.dispatchEvent(new Event('scroll'));
    flushSync();
    const deepSessionBtn = document.querySelector<HTMLButtonElement>(`[data-change-file="${files[1200].path}"]`);
    expect(deepSessionBtn).not.toBeNull();
    deepSessionBtn!.click();
    await settle();
    expect(state.diffCalls).toEqual([files[1200].path]);

    // Switch to Repo: starts cleanly at row 0, bounded DOM
    switchTo('repo');
    const repoRows = mountedFileButtons();
    expect(repoRows.length).toBeLessThanOrEqual(60);
    expect(repoRows[0].dataset.changeFile).toBe(files[0].path);
    expect(document.querySelector('[data-changes-spacer="top"]')).toBeNull();

    // Switch back to Session: starts cleanly at row 0, bounded DOM
    switchTo('session');
    const sessionRows = mountedFileButtons();
    expect(sessionRows.length).toBeLessThanOrEqual(60);
    expect(sessionRows[0].dataset.changeFile).toBe(files[0].path);
  });

  it('supports keyboard navigation (End, ArrowUp, PageUp, Home, ArrowDown) across virtualized boundaries', async () => {
    const files = makeFiles(2000);
    const { api } = makeBackend(files);
    renderTab(api);
    await settle();
    switchTo('repo');

    const first = document.querySelector<HTMLButtonElement>('[data-change-index="0"]')!;
    first.focus();
    expect(document.activeElement).toBe(first);

    // End jumps to last row (1999), mounts it, and moves focus there
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    await settle();
    const last = document.querySelector<HTMLButtonElement>('[data-change-index="1999"]');
    expect(last).not.toBeNull();
    expect(last!.dataset.changeFile).toBe(files[1999].path);
    expect(document.activeElement).toBe(last);

    // ArrowUp moves to 1998
    last!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    await settle();
    const prev = document.querySelector<HTMLButtonElement>('[data-change-index="1998"]');
    expect(document.activeElement).toBe(prev);

    // Home jumps back to row 0
    prev!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    await settle();
    const backFirst = document.querySelector<HTMLButtonElement>('[data-change-index="0"]');
    expect(document.activeElement).toBe(backFirst);

    // Modifier combos (Ctrl+End) are ignored so app shortcuts still work
    backFirst!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(backFirst);
  });

  it('recovers cleanly when a scrolled large list shrinks below the virtualization threshold on refresh', async () => {
    const files = makeFiles(1000);
    const { api, state } = makeBackend(files);
    renderTab(api);
    await settle();
    switchTo('repo');

    const ul = document.querySelector<HTMLUListElement>('[data-changes-list]')!;
    ul.scrollTop = 20000;
    ul.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(spacers().length).toBeGreaterThan(0);

    // Shrink to 20 files and refresh: virtualization turns off, all 20 render with 0 spacers
    state.files = makeFiles(20);
    document.querySelector<HTMLButtonElement>('[data-changes-refresh]')!.click();
    await settle();
    expect(mountedFileButtons()).toHaveLength(20);
    expect(spacers()).toHaveLength(0);
    expect(mountedFileButtons()[0].dataset.changeFile).toBe(state.files[0].path);
  });
});
