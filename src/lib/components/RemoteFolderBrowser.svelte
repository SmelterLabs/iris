<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import {
    INITIAL_BROWSER_STATE,
    applyListingOutcome,
    breadcrumbs,
    browserShortcuts,
    cleanFolderPath,
    describeGit,
    isAbsoluteFolderPath,
    shouldRetryFromHome,
    type BrowserState,
    type FolderHost,
  } from '../projectFolder';
  import { getFolderStartDir, listHostFolders } from '../projectFolderIpc';
  import {
    REMOTE_FOLDER_DEFAULT_ROW_HEIGHT,
    REMOTE_FOLDER_DEFAULT_VIEWPORT_HEIGHT,
    computeRemoteFolderWindow,
    createRemoteFolderCache,
  } from '../remoteFolderWindow';
  import SidebarIcon from './SidebarIcon.svelte';

  /**
   * Folder browser for a host on another computer, where the system folder dialog cannot look.
   * It lists folders only, through the gateway's optional bridge plugin. When the gateway has
   * no such route it reports that through `onUnavailable` and shows nothing.
   */
  interface Props {
    host: FolderHost;
    /** Folder to open first; empty opens the folder last picked from, else the home folder. */
    startPath?: string;
    onSelect: (path: string) => void;
    onCancel: () => void;
    /** The host's gateway cannot list folders; the caller falls back to a typed path. */
    onUnavailable: (reason: string) => void;
  }

  let { host, startPath = '', onSelect, onCancel, onUnavailable }: Props = $props();

  let view = $state<BrowserState>(INITIAL_BROWSER_STATE);
  let busy = $state(false);
  let showHidden = $state(false);
  let listEl = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(REMOTE_FOLDER_DEFAULT_VIEWPORT_HEIGHT);
  let rowHeight = $state(REMOTE_FOLDER_DEFAULT_ROW_HEIGHT);
  let requestSeq = 0;
  let mountedHostId: string | null = null;

  const listingCache = createRemoteFolderCache();

  const listing = $derived(view.listing);
  const entries = $derived(listing?.entries ?? []);
  const folderWindow = $derived(
    computeRemoteFolderWindow(entries.length, scrollTop, viewportHeight, rowHeight),
  );
  const visibleEntries = $derived(
    folderWindow.windowed ? entries.slice(folderWindow.start, folderWindow.end) : entries,
  );
  const crumbs = $derived(listing ? breadcrumbs(listing.path, listing.separator) : []);
  const shortcuts = $derived(browserShortcuts(listing));
  const git = $derived(listing?.git.isRepo ? describeGit(listing.git) : null);

  function resetScroll() {
    scrollTop = 0;
    if (listEl) listEl.scrollTop = 0;
  }

  function syncScrollForListing(prevPath: string | null, nextPath: string, nextCount: number, preservePosition: boolean) {
    if (!preservePosition || prevPath !== nextPath) {
      resetScroll();
      return;
    }
    const maxScroll = Math.max(0, Math.round(nextCount * rowHeight - viewportHeight));
    if (scrollTop > maxScroll) {
      scrollTop = maxScroll;
      if (listEl) listEl.scrollTop = maxScroll;
    }
  }

  function handleListScroll() {
    if (!listEl || !folderWindow.windowed) return;
    const nextScrollTop = listEl.scrollTop;
    const nextWindow = computeRemoteFolderWindow(entries.length, nextScrollTop, viewportHeight, rowHeight);
    if (nextWindow.start !== folderWindow.start || nextWindow.end !== folderWindow.end) {
      scrollTop = nextScrollTop;
    }
  }

  function measureGeometry(container: HTMLDivElement) {
    untrack(() => {
      const ch = container.clientHeight;
      if (ch > 0 && Math.abs(ch - viewportHeight) >= 1) viewportHeight = ch;
      const firstRow = container.querySelector<HTMLElement>('[role="listitem"]');
      if (firstRow) {
        const rh = firstRow.getBoundingClientRect().height;
        if (rh >= 16 && Math.abs(rh - rowHeight) >= 0.25) rowHeight = rh;
      }
    });
  }

  $effect(() => {
    const container = listEl;
    const active = folderWindow.windowed;
    void listing;
    if (!container || !active) return;
    measureGeometry(container);
    if (typeof ResizeObserver === 'undefined') return;
    let observedRow = container.querySelector<HTMLElement>('[role="listitem"]');
    const ro = new ResizeObserver(() => {
      measureGeometry(container);
      scrollTop = container.scrollTop;
      const row = container.querySelector<HTMLElement>('[role="listitem"]');
      if (row && row !== observedRow) {
        if (observedRow) ro.unobserve(observedRow);
        observedRow = row;
        ro.observe(row);
      }
    });
    ro.observe(container);
    if (observedRow) ro.observe(observedRow);
    return () => ro.disconnect();
  });

  $effect(() => {
    const currentHostId = host.id;
    untrack(() => {
      if (mountedHostId === null || currentHostId === mountedHostId) return;
      mountedHostId = currentHostId;
      listingCache.clear();
      view = INITIAL_BROWSER_STATE;
      resetScroll();
      void open(isAbsoluteFolderPath(startPath) ? startPath : '', true, true);
    });
  });

  async function open(path: string, fallBackToHome = false, bypassCache = false) {
    const targetHostId = host.id;
    const targetHidden = showHidden;
    const normPath = cleanFolderPath(path);
    const prevPath = view.listing?.path ?? null;

    if (!bypassCache && normPath) {
      const cached = listingCache.get(targetHostId, normPath, targetHidden);
      if (cached) {
        requestSeq += 1;
        busy = false;
        view = applyListingOutcome(view, { status: 'ok', message: null, listing: cached }, host.name);
        syncScrollForListing(prevPath, cached.path, cached.entries.length, false);
        return;
      }
    }

    const seq = ++requestSeq;
    busy = true;
    try {
      let outcome = await listHostFolders(targetHostId, path, targetHidden);
      if (seq !== requestSeq) return;
      if (fallBackToHome && shouldRetryFromHome(path, outcome)) {
        outcome = await listHostFolders(targetHostId, '', targetHidden);
        if (seq !== requestSeq) return;
      }
      if (outcome.status === 'ok' && outcome.listing) {
        listingCache.set(targetHostId, outcome.listing.path, targetHidden, outcome.listing);
        syncScrollForListing(
          prevPath,
          outcome.listing.path,
          outcome.listing.entries.length,
          bypassCache && prevPath === outcome.listing.path,
        );
      } else {
        if (normPath) listingCache.invalidate(targetHostId, normPath, targetHidden);
        if (outcome.status === 'no_bridge') listingCache.clear(targetHostId);
      }
      view = applyListingOutcome(view, outcome, host.name);
      if (view.phase === 'no_bridge') onUnavailable(view.error ?? '');
    } catch (err) {
      if (seq !== requestSeq) return;
      if (normPath) listingCache.invalidate(targetHostId, normPath, targetHidden);
      view = applyListingOutcome(
        view,
        { status: 'unreachable', message: err instanceof Error ? err.message : String(err), listing: null },
        host.name,
      );
    } finally {
      if (seq === requestSeq) busy = false;
    }
  }

  onMount(() => {
    mountedHostId = host.id;
    const mountSeq = requestSeq;
    void (async () => {
      const wanted = isAbsoluteFolderPath(startPath)
        ? startPath
        : ((await getFolderStartDir(host.id).catch(() => null)) ?? '');
      if (mountSeq !== requestSeq) return;
      await open(wanted, true);
    })();
    return () => {
      requestSeq += 1;
      listingCache.clear();
    };
  });

  function toggleHidden() {
    showHidden = !showHidden;
    resetScroll();
    void open(listing?.path ?? '');
  }
</script>

<div class="iris-card-subtle flex min-h-0 flex-col text-xs" aria-busy={busy}>
  <!-- Where we are: one step per folder, each a way back up. -->
  <div class="iris-hairline-b flex items-center gap-1.5 px-2 py-1.5">
    <button
      type="button"
      class="iris-control grid size-6 shrink-0 place-items-center disabled:opacity-40"
      aria-label="Up one level"
      title="Up one level"
      disabled={busy || !listing?.parent}
      onclick={() => listing?.parent && void open(listing.parent)}
    >
      <SidebarIcon name="chevron" size={12} class="-rotate-90" />
    </button>
    <nav
      class="flex min-w-0 flex-1 flex-wrap items-center gap-x-0.5 gap-y-1"
      aria-label="Folder path on {host.name}"
    >
      {#each crumbs as crumb, index (crumb.path)}
        {#if index > 0}
          <span class="iris-dim" aria-hidden="true">›</span>
        {/if}
        <button
          type="button"
          class="iris-focus-ring iris-wash-hover max-w-[12rem] truncate rounded px-1 py-0.5 font-mono text-[11px] {index ===
          crumbs.length - 1
            ? 'iris-ink'
            : 'iris-muted'}"
          aria-current={index === crumbs.length - 1 ? 'location' : undefined}
          disabled={busy}
          title={crumb.path}
          onclick={() => void open(crumb.path, false, crumb.path === listing?.path)}
        >
          {crumb.label}
        </button>
      {:else}
        <span class="px-1 iris-dim">{view.phase === 'loading' ? `Asking ${host.name}…` : host.name}</span>
      {/each}
    </nav>
  </div>

  {#if shortcuts.length > 0}
    <div class="iris-hairline-b flex flex-wrap items-center gap-1.5 px-2 py-1.5">
      {#each shortcuts as place (place.path)}
        <button
          type="button"
          class="iris-pill px-2 py-0.5 text-[11px]"
          disabled={busy}
          title={place.path}
          onclick={() => void open(place.path, false, place.path === listing?.path)}
        >
          {place.label}
        </button>
      {/each}
      <label class="ml-auto flex items-center gap-1.5 text-[11px] iris-muted">
        <input type="checkbox" checked={showHidden} disabled={busy} onchange={toggleHidden} />
        Show hidden folders
      </label>
    </div>
  {/if}

  {#if view.error && view.phase !== 'no_bridge'}
    <div class="iris-tint-err flex items-start justify-between gap-2 px-3 py-2 text-[11px]" role="alert">
      <span class="[overflow-wrap:anywhere]">{view.error}</span>
      {#if view.phase === 'failed'}
        <button type="button" class="shrink-0 underline hover:opacity-80" onclick={() => void open('', false, true)}>
          Try again
        </button>
      {/if}
    </div>
  {/if}

  <!-- Sub-folders of the folder shown. Opening one goes a level down. -->
  <div
    bind:this={listEl}
    class="max-h-56 min-h-24 overflow-y-auto p-1"
    role="list"
    aria-label="Folders in {listing?.name ?? host.name}"
    onscroll={handleListScroll}
  >
    {#if view.phase === 'loading'}
      <div class="space-y-px">
        {#each [1, 2, 3, 4] as _}
          <div class="iris-skeleton h-[26px] animate-pulse rounded-lg"></div>
        {/each}
      </div>
    {:else if listing}
      {#if folderWindow.windowed && folderWindow.topSpacerPx > 0}
        <div aria-hidden="true" data-folder-spacer="top" style="height: {folderWindow.topSpacerPx}px"></div>
      {/if}
      {#each visibleEntries as entry, i (entry.path)}
        <div
          role="listitem"
          aria-setsize={folderWindow.windowed ? entries.length : undefined}
          aria-posinset={folderWindow.windowed ? folderWindow.start + i + 1 : undefined}
        >
          <button
            type="button"
            class="iris-row iris-focus-ring flex min-h-[26px] w-full items-center gap-1.5 px-2 py-0.5 text-left disabled:opacity-60"
            disabled={busy}
            title="Open {entry.path}"
            onclick={() => void open(entry.path)}
          >
            <SidebarIcon name="folder" class="iris-dim" />
            <span class="min-w-0 flex-1 truncate text-[13px]">{entry.name}</span>
            <SidebarIcon name="chevron" size={11} class="iris-dim" />
          </button>
        </div>
      {:else}
        <p class="grid min-h-20 place-items-center px-2 text-center iris-dim">
          {showHidden ? 'No folders in here.' : 'No folders in here. Hidden folders are not shown.'}
        </p>
      {/each}
      {#if folderWindow.windowed && folderWindow.bottomSpacerPx > 0}
        <div aria-hidden="true" data-folder-spacer="bottom" style="height: {folderWindow.bottomSpacerPx}px"></div>
      {/if}
      {#if listing.truncated}
        <p class="px-2 py-1.5 text-[11px] iris-dim">
          Only the first {listing.entries.length} folders are listed. Open one of them, or enter the path
          manually.
        </p>
      {/if}
    {/if}
  </div>

  <div class="iris-hairline-t flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
    <span class="min-w-0 flex-1 truncate text-[11px] iris-dim" title={listing?.path}>
      {#if listing}
        {git ?? `On ${host.name}`}
      {/if}
    </span>
    <div class="flex shrink-0 items-center gap-1.5">
      <button type="button" class="iris-control px-2.5 py-1 text-[11px]" onclick={onCancel}>Cancel</button>
      <button
        type="button"
        class="iris-btn-primary px-2.5 py-1 text-[11px] disabled:opacity-50"
        disabled={busy || !listing}
        onclick={() => listing && onSelect(listing.path)}
      >
        Select this folder
      </button>
    </div>
  </div>
</div>
