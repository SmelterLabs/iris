<script lang="ts">
  import { onMount } from 'svelte';
  import {
    INITIAL_BROWSER_STATE,
    applyListingOutcome,
    breadcrumbs,
    browserShortcuts,
    describeGit,
    isAbsoluteFolderPath,
    shouldRetryFromHome,
    type BrowserState,
    type FolderHost,
  } from '../projectFolder';
  import { getFolderStartDir, listHostFolders } from '../projectFolderIpc';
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
  let requestSeq = 0;

  const listing = $derived(view.listing);
  const crumbs = $derived(listing ? breadcrumbs(listing.path, listing.separator) : []);
  const shortcuts = $derived(browserShortcuts(listing));
  const git = $derived(listing?.git.isRepo ? describeGit(listing.git) : null);

  async function open(path: string, fallBackToHome = false) {
    const seq = ++requestSeq;
    busy = true;
    try {
      let outcome = await listHostFolders(host.id, path, showHidden);
      if (seq !== requestSeq) return;
      if (fallBackToHome && shouldRetryFromHome(path, outcome)) {
        outcome = await listHostFolders(host.id, '', showHidden);
        if (seq !== requestSeq) return;
      }
      view = applyListingOutcome(view, outcome, host.name);
      if (view.phase === 'no_bridge') onUnavailable(view.error ?? '');
    } catch (err) {
      if (seq !== requestSeq) return;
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
    void (async () => {
      const wanted = isAbsoluteFolderPath(startPath)
        ? startPath
        : ((await getFolderStartDir(host.id).catch(() => null)) ?? '');
      await open(wanted, true);
    })();
    return () => {
      requestSeq += 1;
    };
  });

  function toggleHidden() {
    showHidden = !showHidden;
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
          class="iris-focus-ring iris-wash-hover max-w-[12rem] truncate rounded px-1 py-0.5 font-mono text-scaled-[11px] {index ===
          crumbs.length - 1
            ? 'iris-ink'
            : 'iris-muted'}"
          aria-current={index === crumbs.length - 1 ? 'location' : undefined}
          disabled={busy}
          title={crumb.path}
          onclick={() => void open(crumb.path)}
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
          class="iris-pill px-2 py-0.5 text-scaled-[11px]"
          disabled={busy}
          title={place.path}
          onclick={() => void open(place.path)}
        >
          {place.label}
        </button>
      {/each}
      <label class="ml-auto flex items-center gap-1.5 text-scaled-[11px] iris-muted">
        <input type="checkbox" checked={showHidden} disabled={busy} onchange={toggleHidden} />
        Show hidden folders
      </label>
    </div>
  {/if}

  {#if view.error && view.phase !== 'no_bridge'}
    <div class="iris-tint-err flex items-start justify-between gap-2 px-3 py-2 text-scaled-[11px]" role="alert">
      <span class="[overflow-wrap:anywhere]">{view.error}</span>
      {#if view.phase === 'failed'}
        <button type="button" class="shrink-0 underline hover:opacity-80" onclick={() => void open('')}>
          Try again
        </button>
      {/if}
    </div>
  {/if}

  <!-- Sub-folders of the folder shown. Opening one goes a level down. -->
  <div class="max-h-56 min-h-24 overflow-y-auto p-1" role="list" aria-label="Folders in {listing?.name ?? host.name}">
    {#if view.phase === 'loading'}
      <div class="space-y-px">
        {#each [1, 2, 3, 4] as _}
          <div class="iris-skeleton h-[26px] animate-pulse rounded-lg"></div>
        {/each}
      </div>
    {:else if listing}
      {#each listing.entries as entry (entry.path)}
        <div role="listitem">
          <button
            type="button"
            class="iris-row iris-focus-ring flex min-h-[26px] w-full items-center gap-1.5 px-2 py-0.5 text-left disabled:opacity-60"
            disabled={busy}
            title="Open {entry.path}"
            onclick={() => void open(entry.path)}
          >
            <SidebarIcon name="folder" class="iris-dim" />
            <span class="min-w-0 flex-1 truncate text-scaled-[13px]">{entry.name}</span>
            <SidebarIcon name="chevron" size={11} class="iris-dim" />
          </button>
        </div>
      {:else}
        <p class="grid min-h-20 place-items-center px-2 text-center iris-dim">
          {showHidden ? 'No folders in here.' : 'No folders in here. Hidden folders are not shown.'}
        </p>
      {/each}
      {#if listing.truncated}
        <p class="px-2 py-1.5 text-scaled-[11px] iris-dim">
          Only the first {listing.entries.length} folders are listed. Open one of them, or enter the path
          manually.
        </p>
      {/if}
    {/if}
  </div>

  <div class="iris-hairline-t flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
    <span class="min-w-0 flex-1 truncate text-scaled-[11px] iris-dim" title={listing?.path}>
      {#if listing}
        {git ?? `On ${host.name}`}
      {/if}
    </span>
    <div class="flex shrink-0 items-center gap-1.5">
      <button type="button" class="iris-control px-2.5 py-1 text-scaled-[11px]" onclick={onCancel}>Cancel</button>
      <button
        type="button"
        class="iris-btn-primary px-2.5 py-1 text-scaled-[11px] disabled:opacity-50"
        disabled={busy || !listing}
        onclick={() => listing && onSelect(listing.path)}
      >
        Select this folder
      </button>
    </div>
  </div>
</div>
