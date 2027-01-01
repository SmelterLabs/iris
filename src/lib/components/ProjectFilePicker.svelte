<script lang="ts">
  import { viewport } from '../compactViewport.svelte';
  import { tick, untrack } from 'svelte';
  import { formatBytes } from '../attachments';
  import { searchProjectFiles, type ProjectEntry, type ProjectFilesOutcome } from '../attachmentsIpc';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    open: boolean;
    agentId: string;
    /** The session's project folder on the agent's host. */
    root: string;
    hostName: string;
    /** Host paths that are attached already; they are shown as chosen and cannot be added twice. */
    attached?: readonly string[];
    onClose: () => void;
    onAttach: (entries: ProjectEntry[]) => void;
    /** Replaces the search for tests. */
    search?: typeof searchProjectFiles;
  }

  let { open, agentId, root, hostName, attached = [], onClose, onAttach, search = searchProjectFiles }: Props = $props();

  const SEARCH_DELAY_MS = 140;

  let query = $state('');
  let outcome = $state<ProjectFilesOutcome | null>(null);
  let loading = $state(false);
  let failure = $state<string | null>(null);
  let highlight = $state(0);
  let chosen = $state<Record<string, ProjectEntry>>({});
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let returnFocusTo: HTMLElement | null = null;

  const entries = $derived(outcome?.status === 'ok' ? outcome.entries : []);
  const chosenCount = $derived(Object.keys(chosen).length);
  const attachedSet = $derived(new Set(attached));

  const problem = $derived.by(() => {
    if (failure) return failure;
    if (!outcome || outcome.status === 'ok') return null;
    if (outcome.message) return outcome.message;
    switch (outcome.status) {
      case 'missing':
        return `The project folder does not exist on ${hostName}.`;
      case 'not_a_directory':
        return 'The project folder is a file, not a folder.';
      case 'denied':
        return `The project folder cannot be opened on ${hostName}: access is denied.`;
      case 'no_bridge':
        return `${hostName} cannot list files: its gateway has no Iris bridge plugin, or an older one.`;
      case 'invalid':
        return 'The project folder is not a full path.';
      default:
        return `${hostName} could not be reached.`;
    }
  });

  // Reset each time the picker opens.
  $effect(() => {
    if (!open) {
      returnFocusTo?.focus();
      returnFocusTo = null;
      return;
    }
    returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    query = '';
    chosen = {};
    highlight = 0;
    outcome = null;
    failure = null;
    void tick().then(() => inputEl?.focus());
  });

  // Search as the query changes, a moment after the last keystroke.
  $effect(() => {
    if (!open) return;
    const q = query.trim();
    const [aid, folder] = [agentId, root];
    let cancelled = false;
    loading = true;
    const timer = setTimeout(
      () => {
        search(aid, folder, q)
          .then((result) => {
            if (cancelled) return;
            outcome = result;
            failure = null;
            highlight = 0;
          })
          .catch((err) => {
            if (cancelled) return;
            outcome = null;
            failure = err instanceof Error ? err.message : String(err);
          })
          .finally(() => {
            if (!cancelled) loading = false;
          });
      },
      // The first listing comes at once; later ones wait for a pause in typing.
      untrack(() => outcome) === null ? 0 : SEARCH_DELAY_MS,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  $effect(() => {
    const index = highlight;
    listEl?.querySelector<HTMLElement>(`[data-entry-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  });

  function toggle(entry: ProjectEntry) {
    if (attachedSet.has(entry.hostPath)) return;
    const next = { ...chosen };
    if (next[entry.hostPath]) delete next[entry.hostPath];
    else next[entry.hostPath] = entry;
    chosen = next;
  }

  function attach() {
    let picked = Object.values(chosen);
    if (picked.length === 0) {
      const current = entries[highlight];
      if (current && !attachedSet.has(current.hostPath)) picked = [current];
    }
    if (picked.length === 0) return;
    onAttach(picked);
    onClose();
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.target !== inputEl) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (entries.length === 0) return;
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      highlight = (highlight + step + entries.length) % entries.length;
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      attach();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const current = entries[highlight];
      if (current) toggle(current);
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    data-project-file-picker
    onclick={onClose}
    onkeydown={handleKeydown}
  >
    <div
      class="iris-float flex max-h-[80vh] w-full max-w-xl flex-col p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="project-file-picker-title"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-2 flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h2 id="project-file-picker-title" class="text-sm font-semibold iris-ink">Add from the project</h2>
          <p class="truncate font-mono text-scaled-[11px] iris-dim" title={root}>{root} · {hostName}</p>
        </div>
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring grid size-6 shrink-0 place-items-center rounded iris-dim"
          aria-label="Close"
          title="Close (Esc)"
          onclick={onClose}
        >
          <SidebarIcon name="close" size={12} />
        </button>
      </div>

      <label class="iris-input mb-2 flex items-center gap-2 px-2.5 py-1.5">
        <SidebarIcon name="search" size={13} class="iris-dim" />
        <span class="sr-only">Search files and folders</span>
        <input
          bind:this={inputEl}
          bind:value={query}
          type="text"
          class="min-w-0 flex-1 bg-transparent text-xs iris-ink placeholder:opacity-55 focus:outline-none"
          placeholder="Search files and folders by name or path"
          autocomplete="off"
          spellcheck="false"
          role="combobox"
          aria-expanded="true"
          aria-controls="project-file-picker-list"
          aria-activedescendant={entries[highlight] ? `project-file-entry-${highlight}` : undefined}
        />
        {#if loading}<span class="shrink-0 text-scaled-[10.5px] iris-dim">Searching…</span>{/if}
      </label>

      <div
        bind:this={listEl}
        id="project-file-picker-list"
        class="min-h-40 flex-1 overflow-y-auto"
        role="listbox"
        aria-multiselectable="true"
        aria-label="Files and folders"
      >
        {#if problem}
          <div class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{problem}</div>
        {:else if entries.length === 0}
          <div class="px-2 py-6 text-center text-xs iris-dim">
            {loading || !outcome ? 'Searching the project…' : query.trim() ? 'Nothing in the project matches.' : 'This folder is empty.'}
          </div>
        {:else}
          {#each entries as entry, index (entry.kind + ':' + entry.hostPath)}
            {@const isAttached = attachedSet.has(entry.hostPath)}
            {@const isChosen = Boolean(chosen[entry.hostPath]) || isAttached}
            <button
              type="button"
              id="project-file-entry-{index}"
              role="option"
              aria-selected={isChosen}
              aria-disabled={isAttached}
              data-entry-index={index}
              tabindex="-1"
              class="flex w-full items-center gap-2 px-2 py-1 text-left {index === highlight ? 'iris-row-selected' : 'iris-row'} {isAttached
                ? 'opacity-55'
                : ''}"
              onmouseenter={() => (highlight = index)}
              onclick={() => {
                toggle(entry);
                inputEl?.focus();
              }}
              ondblclick={() => {
                if (!isAttached) {
                  chosen = { ...chosen, [entry.hostPath]: entry };
                  attach();
                }
              }}
            >
              <span
                class="grid size-3.5 shrink-0 place-items-center rounded-sm"
                style="box-shadow: inset 0 0 0 1px var(--glass-hairline-strong);"
              >
                {#if isChosen}<SidebarIcon name="check" size={11} />{/if}
              </span>
              <SidebarIcon name={entry.kind === 'folder' ? 'folder' : 'file'} size={13} class="iris-dim" />
              <span class="shrink-0 text-xs font-medium iris-ink compact:min-w-0 compact:shrink compact:truncate">{entry.name}</span>
              <span class="min-w-0 flex-1 truncate font-mono text-scaled-[10.5px] iris-dim">{entry.path}</span>
              {#if isAttached}
                <span class="shrink-0 text-scaled-[10px] iris-dim">attached</span>
              {:else if entry.kind === 'file' && entry.size !== null}
                <span class="shrink-0 text-scaled-[10px] iris-dim">{formatBytes(entry.size)}</span>
              {/if}
            </button>
          {/each}
          {#if outcome?.truncated}
            <p class="px-2 py-1.5 text-scaled-[10.5px] iris-dim">More match than are listed. Type more to narrow the search.</p>
          {/if}
        {/if}
      </div>

      <div class="iris-hairline-t mt-2 flex items-center justify-between gap-3 pt-2.5">
        <span class="min-w-0 truncate text-scaled-[10.5px] iris-dim compact:whitespace-normal">
          {viewport.compact ? 'Tap to choose.' : 'Up/Down to move · Enter to choose · Ctrl+Enter to attach.'} The agent opens these by path; nothing is copied.
        </span>
        <div class="flex shrink-0 items-center gap-2">
          <button type="button" class="iris-control px-3 py-1 text-xs" onclick={onClose}>Cancel</button>
          <button
            type="button"
            class="iris-btn-primary px-3 py-1 text-xs disabled:opacity-40"
            disabled={chosenCount === 0 && !entries[highlight]}
            data-attach-chosen
            onclick={attach}
          >
            {chosenCount > 1 ? `Attach ${chosenCount} items` : 'Attach'}
          </button>
        </div>
      </div>
    </div>
  </div>
{/if}
