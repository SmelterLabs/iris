<script lang="ts">
  import { viewport } from '../compactViewport.svelte';
  import { onDestroy, tick, untrack } from 'svelte';
  import {
    FILE_EXPLORER_COMPACT_ROW_HEIGHT,
    FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT,
    FILE_EXPLORER_DESKTOP_ROW_HEIGHT,
    computeFileExplorerWindow,
    scrollOffsetForFileRow,
    shouldUpdateFileExplorerScroll,
  } from '../fileExplorerWindow';
  import { isArtifactPreviewable, detectArtifactFormat, openInArtifacts } from '../artifacts';
  import {
    EMPTY_GIT_INDEX,
    LOADING_NODE,
    breadcrumbs,
    buildGitIndex,
    explorerRootFor,
    filterRows,
    flattenTree,
    foldersToRefresh,
    gitDotFor,
    gitDotLabel,
    nodeFromListing,
    relativePath,
    visibleEntries,
    type DirEntry,
    type FilterRow,
    type FolderNodes,
    type GitDot,
    type GitIndex,
  } from '../fileExplorer';
  import { menuTarget, openContextMenu, type MenuEntry } from '../contextMenu.svelte';
  import { fileEntryMenuItems } from '../contextMenus/files';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import { fileExplorerBackend, type FileExplorerBackend } from '../fileExplorerIpc';
  import { isRunTerminal } from '../runs';
  import { railRequests } from '../railRequests.svelte';
  import type { RightRailTabProps } from '../rightRailTabs';
  import FileExplorerIcon from './FileExplorerIcon.svelte';
  import SidebarIcon from './SidebarIcon.svelte';
  import RightRailIcon from './RightRailIcon.svelte';

  /**
   * The Files tab of the right rail: the file tree of the folder the session on screen works
   * in. A folder's children are asked for when it is expanded, never ahead of time, and
   * nothing is read while another tab is shown.
   */
  interface Props extends RightRailTabProps {
    /** Lists folders, reads git status and searches. Replaced in tests. */
    backend?: FileExplorerBackend;
    /** Shows a file in the Artifacts tab. Replaced in tests. */
    openArtifact?: typeof openInArtifacts;
    /** How long typing in the filter rests before the search starts, in milliseconds. */
    filterDelay?: number;
  }

  let {
    active,
    context,
    backend = fileExplorerBackend,
    openArtifact = openInArtifacts,
    filterDelay = 160,
  }: Props = $props();

  // --- Where the tree is rooted -----------------------------------------------------------
  const agentId = $derived(context.session?.agentId ?? '');
  const sessionRoot = $derived(explorerRootFor(context.session, context.projectRoot));
  /** What the tree belongs to. A change re-roots it. */
  const scope = $derived(agentId && sessionRoot ? `${agentId}\n${sessionRoot}` : '');
  const isLocal = $derived(context.sessionIsLocal !== false);

  /** A folder chosen from the path bar or a row, shown instead of the session's own. */
  let browseRoot = $state<string | null>(null);
  const root = $derived(browseRoot ?? sessionRoot);

  let nodes = $state.raw<FolderNodes>({});
  let expanded = $state.raw<ReadonlySet<string>>(new Set());
  let showHidden = $state(false);
  let git = $state.raw<GitIndex>(EMPTY_GIT_INDEX);
  let refreshing = $state(false);
  let selectedPath = $state<string | null>(null);
  let notice = $state('');
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  /** Raised whenever the tree is re-rooted, so an answer for the old one is dropped. */
  let generation = 0;
  let loadedScope: string | null = null;
  let wasActive = false;
  /** The root has to be read as soon as the tab is on screen. */
  let stale = true;

  const rootNode = $derived(root ? nodes[root] : undefined);
  /** The root as the host names it, which is what its entries' paths start with. */
  let listedRoot = $state<string | null>(null);
  /** The same for the session's own folder, to tell when a crumb leads back to it. */
  let listedSessionRoot: string | null = null;
  const shownRoot = $derived(listedRoot ?? root ?? '');
  const crumbs = $derived(breadcrumbs(shownRoot));
  /** The path bar shows the last few folders; the ones above them fold into one button. */
  const SHOWN_CRUMBS = 3;
  const shownCrumbs = $derived(crumbs.slice(-SHOWN_CRUMBS));
  const foldedCrumb = $derived(crumbs.length > SHOWN_CRUMBS ? crumbs[crumbs.length - SHOWN_CRUMBS - 1] : null);

  function setNode(path: string, node: FolderNodes[string]) {
    nodes = { ...nodes, [path]: node };
  }

  async function loadFolder(path: string) {
    const owner = generation;
    const agent = agentId;
    const previous = untrack(() => nodes[path]);
    setNode(path, previous ? { ...previous, state: 'loading' } : LOADING_NODE);
    const listing = await backend.list(agent, path);
    if (owner !== generation) return;
    setNode(path, nodeFromListing(listing));
    if (path === untrack(() => root) && listing.status === 'ok') {
      listedRoot = listing.path;
      if (untrack(() => browseRoot) === null) listedSessionRoot = listing.path;
    }
  }

  async function loadGit() {
    const owner = generation;
    const folder = untrack(() => root);
    if (!folder) return;
    const outcome = await backend.gitStatus(agentId, folder);
    if (owner !== generation) return;
    git = buildGitIndex(outcome);
  }

  /** Forget the tree and read the root again: a new session, or a folder chosen to browse. */
  function reroot() {
    generation += 1;
    nodes = {};
    expanded = new Set();
    git = EMPTY_GIT_INDEX;
    listedRoot = null;
    selectedPath = null;
    hoveredPath = null;
    focusedPath = null;
    scrollTop = 0;
    pinnedRowIndex = null;
    if (treeEl) treeEl.scrollTop = 0;
    filter = '';
    stale = true;
    if (untrack(() => active)) loadRoot();
  }

  function loadRoot() {
    stale = false;
    const folder = untrack(() => root);
    if (!folder || !agentId) return;
    void loadFolder(folder);
    void loadGit();
  }

  /** Read again what is on screen: the root, every expanded folder and the git status. */
  /** Asked for while one was under way, which may have listed a folder before it changed. */
  let refreshAgain = false;

  async function refresh() {
    const folder = root;
    if (!folder || !agentId) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    refreshAgain = false;
    const owner = generation;
    const paths = foldersToRefresh(folder, nodes, expanded);
    // Collapsed folders are read again the next time they are expanded.
    const kept: FolderNodes = {};
    for (const path of paths) if (nodes[path]) kept[path] = nodes[path];
    nodes = kept;
    await Promise.all([...paths.map((path) => loadFolder(path)), loadGit()]);
    if (owner === generation) refreshing = false;
    if (query) runFilter(query);
    if (refreshAgain && !refreshing) void refresh();
  }

  $effect(() => {
    const next = scope;
    const on = active;
    untrack(() => {
      if (next !== loadedScope) {
        loadedScope = next;
        browseRoot = null;
        listedSessionRoot = null;
        refreshing = false;
        reroot();
      } else if (on && !wasActive) {
        // Back on screen: the agent may have changed files while another tab was shown.
        if (stale) loadRoot();
        else void refresh();
      }
      wasActive = on;
    });
  });

  /** The turn that runs in this session, if any. */
  const runningTurn = $derived(
    context.activeRun && !isRunTerminal(context.activeRun.status) ? context.activeRun.runId : null,
  );
  let lastTurn: string | null = null;
  $effect(() => {
    const ended = lastTurn !== null && runningTurn !== lastTurn;
    lastTurn = runningTurn;
    if (ended) untrack(() => active && !stale && void refresh());
  });

  function browse(path: string | null) {
    const isSessionRoot = (candidate: string | null) =>
      Boolean(path && candidate && relativePath(path, candidate) === '');
    const target = isSessionRoot(sessionRoot) || isSessionRoot(listedSessionRoot) ? null : path;
    if (target === browseRoot) return;
    browseRoot = target;
    refreshing = false;
    reroot();
  }

  // --- Rows -------------------------------------------------------------------------------
  const rows = $derived(root ? flattenTree(root, nodes, expanded, showHidden) : []);
  const rootEntries = $derived(rootNode ? visibleEntries(rootNode.entries, showHidden) : []);

  function toggleFolder(entry: DirEntry) {
    pinnedRowIndex = null;
    const next = new Set(expanded);
    if (next.has(entry.path)) {
      next.delete(entry.path);
    } else {
      next.add(entry.path);
      const node = nodes[entry.path];
      if (!node || node.state === 'error') void loadFolder(entry.path);
    }
    expanded = next;
  }

  /** An entry with its path below the root, which a filter result brings along. */
  interface Target {
    entry: DirEntry;
    relative: string | null;
  }

  function dotOf(target: Target): GitDot | null {
    return gitDotFor(git, target.relative, target.entry.kind === 'folder');
  }

  // --- Filter -----------------------------------------------------------------------------
  let filter = $state('');
  const query = $derived(filter.trim());
  type FilterView =
    | { phase: 'searching'; query: string }
    | { phase: 'done'; query: string; rows: FilterRow[]; truncated: boolean }
    | { phase: 'failed'; query: string; message: string };
  let filterView = $state.raw<FilterView | null>(null);
  let filterTimer: ReturnType<typeof setTimeout> | undefined;
  let filterToken = 0;
  let filterEl = $state<HTMLInputElement | null>(null);

  // --- Virtual window ---------------------------------------------------------------------
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let measuredRowHeight = $state<number | null>(null);
  let pinnedRowIndex = $state<number | null>(null);
  let hoveredPath = $state<string | null>(null);
  let focusedPath = $state<string | null>(null);
  const rowHeight = $derived(
    measuredRowHeight ??
      (viewport.compact ? FILE_EXPLORER_COMPACT_ROW_HEIGHT : FILE_EXPLORER_DESKTOP_ROW_HEIGHT),
  );

  const treeWindow = $derived(
    computeFileExplorerWindow(rows.length, scrollTop, viewportHeight, rowHeight, {
      pinnedIndex: query ? null : pinnedRowIndex,
    }),
  );
  const visibleTreeRows = $derived(
    treeWindow.virtualized ? rows.slice(treeWindow.start, treeWindow.end) : rows,
  );

  const filterWindow = $derived(
    filterView?.phase === 'done'
      ? computeFileExplorerWindow(filterView.rows.length, scrollTop, viewportHeight, rowHeight, {
          pinnedIndex: query ? pinnedRowIndex : null,
        })
      : null,
  );
  const visibleFilterRows = $derived(
    filterView?.phase === 'done'
      ? filterWindow?.virtualized
        ? filterView.rows.slice(filterWindow.start, filterWindow.end)
        : filterView.rows
      : [],
  );

  const isVirtualized = $derived(query ? Boolean(filterWindow?.virtualized) : treeWindow.virtualized);

  /** Logical entry index for O(1) keyboard navigation and tab-stop lookup. */
  const navIndex = $derived.by(() => {
    const rowIndexByEntryPos: number[] = [];
    const pathByEntryPos: string[] = [];
    const entryPosByPath = new Map<string, number>();
    if (query) {
      if (filterView?.phase === 'done') {
        for (let i = 0; i < filterView.rows.length; i += 1) {
          const path = filterView.rows[i].entry.path;
          entryPosByPath.set(path, pathByEntryPos.length);
          rowIndexByEntryPos.push(i);
          pathByEntryPos.push(path);
        }
      }
    } else {
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (row.type !== 'entry') continue;
        entryPosByPath.set(row.entry.path, pathByEntryPos.length);
        rowIndexByEntryPos.push(i);
        pathByEntryPos.push(row.entry.path);
      }
    }
    return { rowIndexByEntryPos, pathByEntryPos, entryPosByPath };
  });

  /** The row the Tab key lands on: the selected one while mounted, else the first mounted entry. */
  const tabStop = $derived.by(() => {
    if (navIndex.pathByEntryPos.length === 0) return null;
    const win = query ? filterWindow : treeWindow;
    if (selectedPath) {
      const entryPos = navIndex.entryPosByPath.get(selectedPath);
      if (entryPos !== undefined) {
        const rowIdx = navIndex.rowIndexByEntryPos[entryPos];
        if (!win?.virtualized || (rowIdx >= win.start && rowIdx < win.end)) {
          return selectedPath;
        }
      }
    }
    if (win?.virtualized) {
      if (query && filterView?.phase === 'done') {
        return filterView.rows[win.start]?.entry.path ?? navIndex.pathByEntryPos[0];
      }
      for (let i = win.start; i < win.end; i += 1) {
        const row = rows[i];
        if (row?.type === 'entry') return row.entry.path;
      }
    }
    return navIndex.pathByEntryPos[0];
  });

  async function runFilter(text: string) {
    const token = ++filterToken;
    const folder = root;
    if (!folder || !agentId) return;
    const outcome = await backend.search(agentId, folder, text);
    if (token !== filterToken) return;
    scrollTop = 0;
    pinnedRowIndex = null;
    hoveredPath = null;
    focusedPath = null;
    filterView = outcome.ok
      ? { phase: 'done', query: text, rows: filterRows(outcome.entries), truncated: outcome.truncated }
      : { phase: 'failed', query: text, message: outcome.message ?? 'This folder could not be searched.' };
  }

  $effect(() => {
    const text = query;
    clearTimeout(filterTimer);
    untrack(() => {
      filterToken += 1;
      scrollTop = 0;
      pinnedRowIndex = null;
      hoveredPath = null;
      focusedPath = null;
      if (!text) {
        filterView = null;
        return;
      }
      if (filterView?.query !== text) filterView = { phase: 'searching', query: text };
      filterTimer = setTimeout(() => void runFilter(text), filterDelay);
    });
  });

  function clearFilter() {
    filter = '';
    filterEl?.focus();
  }

  // --- Actions ----------------------------------------------------------------------------
  function say(text: string) {
    notice = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice = '';
    }, 1800);
  }

  /** A file the Artifacts tab has a viewer for, or will try as text. */
  function canOpen(entry: DirEntry): boolean {
    return entry.kind === 'file' && detectArtifactFormat(entry.name).kind !== 'unsupported';
  }

  function openEntry(entry: DirEntry) {
    if (!canOpen(entry) || !agentId) return;
    openArtifact({ path: entry.path, agentId, base: null });
  }

  const canAttach = $derived(Boolean(context.attachToChat));

  function attachEntry({ entry, relative }: Target) {
    if (!context.attachToChat) return;
    context.attachToChat([
      {
        path: relative || entry.name,
        name: entry.name,
        kind: entry.kind,
        size: entry.size,
        hostPath: entry.path,
      },
    ]);
    say(`Attached ${entry.name} to the chat`);
  }

  async function copyPath({ entry, relative }: Target, which: 'relative' | 'absolute') {
    const text = which === 'relative' ? relative || entry.name : entry.path;
    try {
      await navigator.clipboard.writeText(text);
      say(which === 'relative' ? 'Copied the relative path' : 'Copied the full path');
    } catch {
      say('The path could not be copied');
    }
  }

  const canReveal = $derived(Boolean(backend.openFolder) && isLocal);
  const revealTitle = $derived(
    !backend.openFolder
      ? 'Opening the file manager needs the Iris desktop app'
      : !isLocal
        ? 'This folder is on another computer'
        : 'Open in the file manager',
  );

  async function reveal(path: string | null) {
    if (!path || !backend.openFolder || !isLocal) return;
    try {
      await backend.openFolder(agentId, path);
    } catch (err) {
      say(typeof err === 'string' && err ? err : 'The folder could not be opened');
    }
  }

  /** The default click: a folder opens or closes, a file with a viewer opens in Artifacts. */
  function activate(entry: DirEntry) {
    selectedPath = entry.path;
    if (entry.kind === 'folder') {
      if (query) {
        filter = '';
        browse(entry.path);
      } else {
        toggleFolder(entry);
      }
      return;
    }
    if (isArtifactPreviewable(entry.name)) openEntry(entry);
  }

  // --- Right-click menu ------------------------------------------------------------------
  /** The folder the file manager shows for an entry: a folder itself, a file's own folder. */
  function folderOf(entry: DirEntry): string | null {
    if (entry.kind === 'folder') return entry.path;
    const crumbs = breadcrumbs(entry.path);
    return crumbs[crumbs.length - 2]?.path ?? null;
  }

  /** What a right-click on a row offers (`contextMenus/files.ts`); the row becomes the selected one. */
  function entryMenu(target: Target): MenuEntry[] {
    const entry = target.entry;
    selectedPath = entry.path;
    return fileEntryMenuItems(
      {
        kind: entry.kind,
        location: { agentId, path: entry.path, base: null, local: isLocal },
        canOpen: canOpen(entry),
        canAttach,
        canReveal,
        revealTitle,
        offerReveal: canReveal || !viewport.compact,
      },
      {
        open: () => openEntry(entry),
        attach: () => attachEntry(target),
        copyPath: () => copyPath(target, 'absolute'),
        copyRelativePath: () => copyPath(target, 'relative'),
        browse: () => browse(entry.path),
        reveal: () => reveal(folderOf(entry)),
      },
    );
  }

  function openEntryMenu(target: Target, event: MouseEvent & { currentTarget: HTMLButtonElement }) {
    const rect = event.currentTarget.getBoundingClientRect();
    openContextMenu({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom),
      label: `Actions for ${target.entry.name}`,
      items: entryMenu(target),
      viaKeyboard: event.detail === 0,
      opener: event.currentTarget,
    });
  }

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('files', () => ({
      reload: root && agentId ? { run: refresh, disabled: refreshing } : null,
    })),
  );

  // A folder someone asked to see here (a project's "Open folder in Files").
  $effect(() => {
    if (!active || !agentId || !railRequests.filesFolder) return;
    // The session's own root is settled by the effect above before this one runs.
    void scope;
    untrack(() => {
      const path = railRequests.takeFilesFolder();
      if (path) browse(path);
    });
  });

  // --- Keyboard & scroll geometry in the tree ---------------------------------------------
  let treeEl = $state<HTMLElement | null>(null);

  function measureGeometry() {
    if (!treeEl) return;
    const nextView = treeEl.clientHeight;
    if (nextView > 0 && Math.abs(nextView - viewportHeight) >= 1) {
      viewportHeight = nextView;
    }
    const sample = treeEl.querySelector<HTMLElement>('.iris-file-row');
    if (sample) {
      const h = sample.getBoundingClientRect().height;
      if (h > 0 && (measuredRowHeight === null || Math.abs(h - measuredRowHeight) >= 0.5)) {
        measuredRowHeight = h;
      }
    }
  }

  $effect(() => {
    void viewport.compact;
    untrack(() => {
      measuredRowHeight = null;
    });
  });

  $effect(() => {
    const el = treeEl;
    const virt = isVirtualized;
    if (!virt || !el) {
      untrack(() => {
        if (scrollTop !== 0) scrollTop = 0;
        if (pinnedRowIndex !== null) pinnedRowIndex = null;
        if (hoveredPath !== null) hoveredPath = null;
        if (focusedPath !== null) focusedPath = null;
      });
      return;
    }
    untrack(() => {
      scrollTop = el.scrollTop;
      measureGeometry();
    });
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureGeometry());
    observer.observe(el);
    return () => observer.disconnect();
  });

  function handleScroll() {
    if (!treeEl) return;
    const next = treeEl.scrollTop;
    const maxScroll = Math.max(0, treeEl.scrollHeight - treeEl.clientHeight);
    if (pinnedRowIndex !== null) pinnedRowIndex = null;
    if (!shouldUpdateFileExplorerScroll(scrollTop, next, rowHeight, maxScroll)) return;
    scrollTop = next;
  }

  function findRowElement(path: string): HTMLElement | null {
    if (!treeEl) return null;
    for (const el of treeEl.querySelectorAll<HTMLElement>('[data-file-row]')) {
      if (el.dataset.path === path) return el;
    }
    return null;
  }

  async function focusEntryAt(next: number) {
    const count = navIndex.pathByEntryPos.length;
    if (count === 0) return;
    const clamped = Math.max(0, Math.min(count - 1, next));
    const targetPath = navIndex.pathByEntryPos[clamped];
    const rowIdx = navIndex.rowIndexByEntryPos[clamped];
    selectedPath = targetPath;

    if (isVirtualized) {
      const currentScroll = treeEl?.scrollTop ?? scrollTop;
      const viewH = treeEl?.clientHeight || viewportHeight || FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT;
      const nextScroll = scrollOffsetForFileRow(currentScroll, viewH, rowIdx, rowHeight);
      if (treeEl && nextScroll !== currentScroll) {
        treeEl.scrollTop = nextScroll;
      }
      if (nextScroll !== scrollTop) scrollTop = nextScroll;
      pinnedRowIndex = rowIdx;
    }

    let element = findRowElement(targetPath);
    if (!element) {
      await tick();
      element = findRowElement(targetPath);
    }
    if (element) {
      element.focus({ preventScroll: isVirtualized });
    }
  }

  function handleRowKeydown(e: KeyboardEvent, target: Target, isExpanded: boolean) {
    if (e.target !== e.currentTarget) return;
    const entry = target.entry;
    const index = navIndex.entryPosByPath.get(entry.path) ?? -1;
    if (index < 0) return;
    switch (e.key) {
      case 'ArrowDown':
        void focusEntryAt(index + 1);
        break;
      case 'ArrowUp':
        void focusEntryAt(index - 1);
        break;
      case 'Home':
        void focusEntryAt(0);
        break;
      case 'End':
        void focusEntryAt(navIndex.pathByEntryPos.length - 1);
        break;
      case 'ArrowRight':
        if (entry.kind !== 'folder' || query) return;
        if (isExpanded) void focusEntryAt(index + 1);
        else toggleFolder(entry);
        break;
      case 'ArrowLeft':
        if (entry.kind !== 'folder' || !isExpanded || query) return;
        toggleFolder(entry);
        break;
      case 'Enter':
      case ' ':
        activate(entry);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  onDestroy(() => {
    generation += 1;
    filterToken += 1;
    clearTimeout(filterTimer);
    clearTimeout(noticeTimer);
  });
</script>

{#snippet entryRow(
  entry: DirEntry,
  depth: number,
  isExpanded: boolean,
  loading: boolean,
  folderHint: string,
  relative: string | null,
)}
  {@const isFolder = entry.kind === 'folder'}
  {@const target = { entry, relative }}
  {@const dot = dotOf(target)}
  {@const showDesktopActions =
    !isVirtualized ||
    hoveredPath === entry.path ||
    focusedPath === entry.path ||
    selectedPath === entry.path}
  <div
    class="iris-file-row {selectedPath === entry.path ? 'iris-file-row-selected' : ''}"
    style="padding-left: {6 + depth * 14}px"
    role="treeitem"
    aria-level={depth + 1}
    aria-expanded={isFolder && !query ? isExpanded : undefined}
    aria-selected={selectedPath === entry.path}
    tabindex={tabStop === entry.path ? 0 : -1}
    title={entry.path}
    data-file-row={entry.name}
    data-path={entry.path}
    data-kind={entry.kind}
    data-hidden={entry.hidden || undefined}
    onclick={() => activate(entry)}
    onkeydown={(e) => handleRowKeydown(e, target, isExpanded)}
    onmouseenter={isVirtualized && !viewport.compact ? () => (hoveredPath = entry.path) : undefined}
    onmouseleave={isVirtualized && !viewport.compact
      ? () => {
          if (hoveredPath === entry.path) hoveredPath = null;
        }
      : undefined}
    onfocusin={isVirtualized && !viewport.compact ? () => (focusedPath = entry.path) : undefined}
    onfocusout={isVirtualized && !viewport.compact
      ? (e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && focusedPath === entry.path) {
            focusedPath = null;
          }
        }
      : undefined}
    use:menuTarget={{ label: `Actions for ${entry.name}`, exclusive: true, items: () => entryMenu(target) }}
  >
    <span class="iris-file-twist {isExpanded ? 'iris-file-twist-open' : ''}">
      {#if isFolder && !query}
        <FileExplorerIcon name="chevron" class="h-2.5 w-2.5" />
      {/if}
    </span>
    <span class="iris-file-icon">
      <FileExplorerIcon name={isFolder ? 'folder' : 'file'} class="h-3.5 w-3.5" />
    </span>
    <span class="iris-file-name {entry.hidden ? 'iris-file-name-hidden' : ''}">{entry.name}</span>
    {#if folderHint}
      <span class="iris-file-hint">{folderHint}</span>
    {/if}
    {#if loading}
      <span class="iris-file-hint" role="status">Loading…</span>
    {/if}
    {#if viewport.compact}
      <!-- A finger cannot hover: the row's menu has a button of its own. -->
      <button
        type="button"
        class="iris-file-action iris-file-more"
        aria-label="Actions for {entry.name}"
        aria-haspopup="menu"
        data-file-action="more"
        onclick={(e) => {
          e.stopPropagation();
          openEntryMenu(target, e);
        }}
      >
        <SidebarIcon name="kebab" size={16} />
      </button>
    {:else if showDesktopActions}
      <span class="iris-file-actions">
        {#if canOpen(entry)}
          <button
            type="button"
            class="iris-file-action"
            title="Open in Artifacts"
            aria-label="Open {entry.name} in Artifacts"
            tabindex="-1"
            data-file-action="open"
            onclick={(e) => {
              e.stopPropagation();
              selectedPath = entry.path;
              openEntry(entry);
            }}
          >
            <FileExplorerIcon name="open" class="h-3 w-3" />
          </button>
        {/if}
        <button
          type="button"
          class="iris-file-action"
          title={canAttach ? 'Attach to chat' : 'Open a chat to attach files'}
          aria-label="Attach {entry.name} to the chat"
          tabindex="-1"
          disabled={!canAttach}
          data-file-action="attach"
          onclick={(e) => {
            e.stopPropagation();
            attachEntry(target);
          }}
        >
          <FileExplorerIcon name="attach" class="h-3 w-3" />
        </button>
        <button
          type="button"
          class="iris-file-action"
          title="Copy relative path"
          aria-label="Copy the relative path of {entry.name}"
          tabindex="-1"
          data-file-action="copy"
          onclick={(e) => {
            e.stopPropagation();
            void copyPath(target, 'relative');
          }}
        >
          <FileExplorerIcon name="copy" class="h-3 w-3" />
        </button>
      </span>
    {/if}
    {#if dot}
      <span
        class="iris-file-dot iris-file-dot-{dot}"
        role="img"
        aria-label={gitDotLabel(dot, isFolder)}
        title={gitDotLabel(dot, isFolder)}
        data-git-dot={dot}
      ></span>
    {/if}
  </div>
{/snippet}

{#snippet centered(title: string, detail: string)}
  <span class="iris-dim"><RightRailIcon name="files" class="h-6 w-6" /></span>
  <h2 class="text-sm font-medium iris-ink">{title}</h2>
  <p class="max-w-[18rem] text-xs leading-relaxed iris-muted">{detail}</p>
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-files-tab>
  {#if !context.session}
    <div class="iris-file-empty" data-files-empty="no-session">
      {@render centered('No session open', 'Open a session to browse the files of its project folder here.')}
    </div>
  {:else if !root}
    <div class="iris-file-empty" data-files-empty="no-folder">
      {@render centered(
        'This session has no project folder',
        'Start a session in a project folder, or give its agent a default folder, to browse its files here.',
      )}
    </div>
  {:else}
    <div class="iris-hairline-b flex shrink-0 flex-col gap-1 px-2 py-1.5">
      <div class="flex min-h-6 items-center gap-1">
        <nav class="iris-file-crumbs" aria-label="Folder path" title={shownRoot} data-files-crumbs>
          {#if foldedCrumb}
            {@const folded = foldedCrumb}
            <button
              type="button"
              class="iris-file-crumb"
              title="Show {folded.path}"
              aria-label="Show {folded.path}"
              data-files-crumb-folded
              onclick={() => browse(folded.path)}
            >
              …
            </button>
          {/if}
          {#each shownCrumbs as crumb, index (crumb.path)}
            {#if (index > 0 && shownCrumbs[index - 1].label !== '/') || (index === 0 && foldedCrumb)}
              <span class="iris-file-crumb-sep" aria-hidden="true">/</span>
            {/if}
            {#if index === shownCrumbs.length - 1}
              <span class="iris-file-crumb iris-file-crumb-current" aria-current="location">
                {crumb.label}
              </span>
            {:else}
              <button
                type="button"
                class="iris-file-crumb"
                title="Show {crumb.path}"
                onclick={() => browse(crumb.path)}
              >
                {crumb.label}
              </button>
            {/if}
          {/each}
        </nav>
        <div class="flex shrink-0 items-center gap-0.5">
          {#if browseRoot}
            <button
              type="button"
              class="iris-file-tool"
              title="Back to the session's folder"
              aria-label="Back to the session's folder"
              data-files-home
              onclick={() => browse(null)}
            >
              <FileExplorerIcon name="home" />
            </button>
          {/if}
          <button
            type="button"
            class="iris-file-tool {showHidden ? 'iris-file-tool-on' : ''}"
            title={showHidden ? 'Hide hidden and ignored items' : 'Show hidden and ignored items'}
            aria-label="Show hidden and ignored items"
            aria-pressed={showHidden}
            data-files-hidden-toggle
            onclick={() => (showHidden = !showHidden)}
          >
            <FileExplorerIcon name={showHidden ? 'eye' : 'eye-off'} />
          </button>
          <button
            type="button"
            class="iris-file-tool"
            title="Refresh"
            aria-label="Refresh"
            disabled={refreshing}
            data-files-refresh
            onclick={() => void refresh()}
          >
            <FileExplorerIcon name="refresh" class="h-3.5 w-3.5 {refreshing ? 'iris-file-spin' : ''}" />
          </button>
          <!-- Never possible from a phone, where a button for it would only take room. -->
          {#if canReveal || !viewport.compact}
            <button
              type="button"
              class="iris-file-tool"
              title={revealTitle}
              aria-label="Open in the file manager"
              disabled={!canReveal}
              data-files-reveal
              onclick={() => void reveal(shownRoot)}
            >
              <FileExplorerIcon name="reveal" />
            </button>
          {/if}
        </div>
      </div>
      <div class="relative">
        <input
          bind:this={filterEl}
          bind:value={filter}
          type="text"
          class="iris-input h-6 w-full pl-2 pr-6 text-scaled-[11.5px]"
          placeholder="Filter files by name"
          aria-label="Filter files by name"
          autocomplete="off"
          spellcheck="false"
          data-files-filter
          onkeydown={(e) => {
            if (e.key === 'Escape' && filter) {
              e.preventDefault();
              e.stopPropagation();
              clearFilter();
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              void focusEntryAt(0);
            }
          }}
        />
        {#if filter}
          <button
            type="button"
            class="iris-file-filter-clear"
            title="Clear the filter"
            aria-label="Clear the filter"
            onclick={clearFilter}
          >
            <FileExplorerIcon name="clear" class="h-2.5 w-2.5" />
          </button>
        {/if}
      </div>
    </div>

    {#if query}
      {#if !filterView || filterView.phase === 'searching'}
        <div class="iris-file-empty">
          <p class="text-xs iris-dim" role="status" data-files-searching>Searching…</p>
        </div>
      {:else if filterView.phase === 'failed'}
        <div class="iris-file-empty" role="alert" data-files-filter-error>
          <h2 class="text-sm font-medium iris-ink">Could not search this folder</h2>
          <p class="max-w-[18rem] text-xs leading-relaxed iris-muted">{filterView.message}</p>
        </div>
      {:else if filterView.rows.length === 0}
        <div class="iris-file-empty" data-files-empty="no-match">
          <h2 class="text-sm font-medium iris-ink">No files match</h2>
          <p class="max-w-[18rem] break-words text-xs leading-relaxed iris-muted">
            Nothing in this folder has “{filterView.query}” in its name or path. Dependency and
            build folders are not searched.
          </p>
        </div>
      {:else}
        <div
          bind:this={treeEl}
          class="iris-file-tree"
          role="tree"
          aria-label="Files matching the filter"
          data-files-results
          onscroll={isVirtualized ? handleScroll : undefined}
        >
          {#if filterWindow && filterWindow.topPad > 0}
            <div aria-hidden="true" data-files-spacer="top" style:height="{filterWindow.topPad}px"></div>
          {/if}
          {#each visibleFilterRows as row (row.key)}
            {@render entryRow(row.entry, 0, false, false, row.folder, row.relative)}
          {/each}
          {#if filterWindow && filterWindow.bottomPad > 0}
            <div aria-hidden="true" data-files-spacer="bottom" style:height="{filterWindow.bottomPad}px"></div>
          {/if}
          {#if filterView.truncated}
            <p class="iris-file-note" style="padding-left: 26px">
              Only the first {filterView.rows.length} matches are listed. Type more to narrow them.
            </p>
          {/if}
        </div>
      {/if}
    {:else if !rootNode || (rootNode.state === 'loading' && rootNode.entries.length === 0)}
      <div class="iris-file-empty">
        <p class="text-xs iris-dim" role="status" data-files-loading>Loading…</p>
      </div>
    {:else if rootNode.state === 'error' && rootNode.problem}
      <div class="iris-file-empty" role="alert" data-files-error={rootNode.status}>
        <h2 class="text-sm font-medium iris-ink">{rootNode.problem.title}</h2>
        <p class="max-w-[19rem] text-xs leading-relaxed iris-muted">{rootNode.problem.detail}</p>
        <p class="max-w-full break-all font-mono text-scaled-[10.5px] iris-dim">{shownRoot}</p>
        <div class="mt-1 flex items-center gap-1.5">
          {#if rootNode.problem.retry}
            <button
              type="button"
              class="iris-pill px-2.5 py-0.5 text-scaled-[11px]"
              data-files-retry
              onclick={loadRoot}
            >
              Try again
            </button>
          {/if}
          {#if browseRoot}
            <button type="button" class="iris-pill px-2.5 py-0.5 text-scaled-[11px]" onclick={() => browse(null)}>
              Back to the session's folder
            </button>
          {/if}
        </div>
      </div>
    {:else if rootEntries.length === 0}
      <div class="iris-file-empty" data-files-empty={rootNode.entries.length > 0 ? 'hidden-only' : 'empty'}>
        {#if rootNode.entries.length > 0}
          {@render centered('Only hidden items here', 'Everything in this folder is hidden by default.')}
          <button
            type="button"
            class="iris-pill mt-1 px-2.5 py-0.5 text-scaled-[11px]"
            onclick={() => (showHidden = true)}
          >
            Show hidden items
          </button>
        {:else}
          {@render centered('This folder is empty', 'Files appear here once the folder has some. Use Refresh to look again.')}
        {/if}
      </div>
    {:else}
      <div
        bind:this={treeEl}
        class="iris-file-tree"
        role="tree"
        aria-label="Project files"
        aria-busy={refreshing}
        data-files-tree
        onscroll={isVirtualized ? handleScroll : undefined}
      >
        {#if treeWindow.topPad > 0}
          <div aria-hidden="true" data-files-spacer="top" style:height="{treeWindow.topPad}px"></div>
        {/if}
        {#each visibleTreeRows as row (row.key)}
          {#if row.type === 'entry'}
            {@render entryRow(
              row.entry,
              row.depth,
              row.expanded,
              row.loading,
              '',
              relativePath(shownRoot, row.entry.path),
            )}
          {:else}
            <p
              class="iris-file-note {row.tone === 'error' ? 'iris-file-note-error' : ''}"
              style="padding-left: {26 + row.depth * 14}px"
              role={row.tone === 'error' ? 'alert' : undefined}
              data-files-note={row.tone}
            >
              <span>{row.text}</span>
              {#if row.retryPath}
                {@const path = row.retryPath}
                <button type="button" class="iris-file-note-retry" onclick={() => void loadFolder(path)}>
                  Try again
                </button>
              {/if}
            </p>
          {/if}
        {/each}
        {#if treeWindow.bottomPad > 0}
          <div aria-hidden="true" data-files-spacer="bottom" style:height="{treeWindow.bottomPad}px"></div>
        {/if}
        {#if rootNode.truncated}
          <p class="iris-file-note" style="padding-left: 26px">
            Only the first {rootNode.entries.length} items are listed.
          </p>
        {/if}
      </div>
    {/if}

    <p class="iris-file-status" role="status" aria-live="polite" data-files-notice>{notice}</p>
  {/if}
</div>
