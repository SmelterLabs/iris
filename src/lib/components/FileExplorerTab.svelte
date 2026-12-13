<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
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
  import { fileExplorerBackend, type FileExplorerBackend } from '../fileExplorerIpc';
  import { clampPopupPosition, moveMenuFocus, portal } from '../menuKeys';
  import type { RightRailTabProps } from '../rightRailTabs';
  import FileExplorerIcon from './FileExplorerIcon.svelte';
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
    filter = '';
    menu = null;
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
  async function refresh() {
    const folder = root;
    if (!folder || !agentId || refreshing) return;
    refreshing = true;
    const owner = generation;
    const paths = foldersToRefresh(folder, nodes, expanded);
    // Collapsed folders are read again the next time they are expanded.
    const kept: FolderNodes = {};
    for (const path of paths) if (nodes[path]) kept[path] = nodes[path];
    nodes = kept;
    await Promise.all([...paths.map((path) => loadFolder(path)), loadGit()]);
    if (owner === generation) refreshing = false;
    if (query) runFilter(query);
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

  /** The row the Tab key lands on: the selected one while it is listed, else the first. */
  const tabStop = $derived.by(() => {
    const paths = query
      ? filterView?.phase === 'done'
        ? filterView.rows.map((row) => row.entry.path)
        : []
      : rows.flatMap((row) => (row.type === 'entry' ? [row.entry.path] : []));
    return selectedPath && paths.includes(selectedPath) ? selectedPath : (paths[0] ?? null);
  });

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

  async function runFilter(text: string) {
    const token = ++filterToken;
    const folder = root;
    if (!folder || !agentId) return;
    const outcome = await backend.search(agentId, folder, text);
    if (token !== filterToken) return;
    filterView = outcome.ok
      ? { phase: 'done', query: text, rows: filterRows(outcome.entries), truncated: outcome.truncated }
      : { phase: 'failed', query: text, message: outcome.message ?? 'This folder could not be searched.' };
  }

  $effect(() => {
    const text = query;
    clearTimeout(filterTimer);
    untrack(() => {
      filterToken += 1;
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

  // --- Context menu -----------------------------------------------------------------------
  const MENU_SIZE = { width: 208, height: 196 };
  let menu = $state.raw<{ x: number; y: number; target: Target } | null>(null);
  let menuEl = $state<HTMLElement | null>(null);
  let menuOpener: HTMLElement | null = null;

  async function openMenu(target: Target, at: { x: number; y: number }, viaKeyboard: boolean) {
    const focused = document.activeElement;
    menuOpener = focused instanceof HTMLElement && focused !== document.body ? focused : null;
    selectedPath = target.entry.path;
    menu = {
      ...clampPopupPosition(at, MENU_SIZE, { width: window.innerWidth, height: window.innerHeight }),
      target,
    };
    if (viaKeyboard) {
      await tick();
      menuEl?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    }
  }

  function closeMenu(returnFocus = false) {
    if (!menu) return;
    menu = null;
    if (returnFocus && menuOpener?.isConnected) menuOpener.focus();
  }

  function menuAction(run: (target: Target) => void | Promise<void>) {
    const target = menu?.target;
    closeMenu(true);
    if (target) void run(target);
  }

  function handleMenuKeydown(e: KeyboardEvent) {
    if (!menuEl) return;
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    moveMenuFocus(menuEl, e);
  }

  // --- Keyboard in the tree ---------------------------------------------------------------
  let treeEl = $state<HTMLElement | null>(null);

  function rowElements(): HTMLElement[] {
    return Array.from(treeEl?.querySelectorAll<HTMLElement>('[data-file-row]') ?? []);
  }

  function handleRowKeydown(e: KeyboardEvent, target: Target, isExpanded: boolean) {
    if (e.target !== e.currentTarget) return;
    const entry = target.entry;
    const row = e.currentTarget as HTMLElement;
    const all = rowElements();
    const index = all.indexOf(row);
    const focusAt = (next: number) => {
      const element = all[Math.max(0, Math.min(all.length - 1, next))];
      if (element) {
        element.focus();
        selectedPath = element.dataset.path ?? null;
      }
    };
    switch (e.key) {
      case 'ArrowDown':
        focusAt(index + 1);
        break;
      case 'ArrowUp':
        focusAt(index - 1);
        break;
      case 'Home':
        focusAt(0);
        break;
      case 'End':
        focusAt(all.length - 1);
        break;
      case 'ArrowRight':
        if (entry.kind !== 'folder' || query) return;
        if (isExpanded) focusAt(index + 1);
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
      case 'ContextMenu':
      case 'F10': {
        if (e.key === 'F10' && !e.shiftKey) return;
        const box = row.getBoundingClientRect();
        void openMenu(target, { x: box.left + 24, y: box.bottom - 2 }, true);
        break;
      }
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

<svelte:window onclick={() => closeMenu()} oncontextmenucapture={() => closeMenu()} onblur={() => closeMenu()} />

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
    oncontextmenu={(e) => {
      e.preventDefault();
      void openMenu(target, { x: e.clientX, y: e.clientY }, false);
    }}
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
        </div>
      </div>
      <div class="relative">
        <input
          bind:this={filterEl}
          bind:value={filter}
          type="text"
          class="iris-input h-6 w-full pl-2 pr-6 text-[11.5px]"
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
              rowElements()[0]?.focus();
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
        >
          {#each filterView.rows as row (row.key)}
            {@render entryRow(row.entry, 0, false, false, row.folder, row.relative)}
          {/each}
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
        <p class="max-w-full break-all font-mono text-[10.5px] iris-dim">{shownRoot}</p>
        <div class="mt-1 flex items-center gap-1.5">
          {#if rootNode.problem.retry}
            <button
              type="button"
              class="iris-pill px-2.5 py-0.5 text-[11px]"
              data-files-retry
              onclick={loadRoot}
            >
              Try again
            </button>
          {/if}
          {#if browseRoot}
            <button type="button" class="iris-pill px-2.5 py-0.5 text-[11px]" onclick={() => browse(null)}>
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
            class="iris-pill mt-1 px-2.5 py-0.5 text-[11px]"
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
      >
        {#each rows as row (row.key)}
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

{#if menu}
  {@const entry = menu.target.entry}
  {@const isFolder = entry.kind === 'folder'}
  <!-- Rendered under <body>: the rail's backdrop filter would re-base a fixed position. -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    use:portal
    bind:this={menuEl}
    class="iris-float fixed z-50 w-52 p-1 text-xs"
    style="left: {menu.x}px; top: {menu.y}px;"
    role="menu"
    aria-label="Actions for {entry.name}"
    tabindex="-1"
    data-files-menu
    onclick={(e) => e.stopPropagation()}
    onkeydown={handleMenuKeydown}
  >
    {#if !isFolder}
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        disabled={!canOpen(entry)}
        title={canOpen(entry) ? undefined : 'Iris has no viewer for this kind of file'}
        data-menu-action="open"
        onclick={() => menuAction((target) => openEntry(target.entry))}
      >
        Open in Artifacts
      </button>
    {/if}
    <button
      type="button"
      role="menuitem"
      class="iris-menu-item"
      disabled={!canAttach}
      data-menu-action="attach"
      onclick={() => menuAction(attachEntry)}
    >
      Attach to chat
    </button>
    <button
      type="button"
      role="menuitem"
      class="iris-menu-item"
      data-menu-action="copy-relative"
      onclick={() => menuAction((target) => copyPath(target, 'relative'))}
    >
      Copy relative path
    </button>
    <button
      type="button"
      role="menuitem"
      class="iris-menu-item"
      data-menu-action="copy-absolute"
      onclick={() => menuAction((target) => copyPath(target, 'absolute'))}
    >
      Copy full path
    </button>
    {#if isFolder}
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        data-menu-action="browse"
        onclick={() => menuAction((target) => browse(target.entry.path))}
      >
        Show only this folder
      </button>
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        disabled={!canReveal}
        title={canReveal ? undefined : revealTitle}
        data-menu-action="reveal"
        onclick={() => menuAction((target) => reveal(target.entry.path))}
      >
        Open in the file manager
      </button>
    {/if}
  </div>
{/if}
