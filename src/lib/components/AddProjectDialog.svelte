<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    defaultFolderHostId,
    findProjectByFolder,
    folderSourceForHost,
    localHostId,
    nextProjectName,
    suggestProjectName,
    type FolderVerdict,
  } from '../projectFolder';
  import { parseCommandError, validateProjectForm } from '../settings/workspace';
  import { matchesShortcut } from '../shortcuts';
  import { createProject } from '../settings/workspaceIpc';
  import type { HostConfig, ProjectConfig } from '../types';
  import FolderChooser from './FolderChooser.svelte';

  /**
   * "New project": choose a folder, give it a display name, add it. The folder is chosen with
   * the shared folder chooser and checked before the project can be added.
   */
  interface Props {
    open: boolean;
    hosts: HostConfig[];
    projects: ProjectConfig[];
    /** Host to look for the folder on first, for example the one the sidebar is filtered to. */
    preferredHostId?: string | null;
    /** A folder dropped from the file manager; `seq` changes with every drop. */
    dropped?: { path: string; seq: number } | null;
    /** A folder is being dragged over the dialog right now. */
    dropHover?: boolean;
    onClose: () => void;
    /** The project was saved. */
    onAdded: (project: ProjectConfig) => void;
    /** The folder already is a project and the user asked to go to it. */
    onJump: (project: ProjectConfig) => void;
    /** Optional extra note appended when the chosen folder already belongs to a project. */
    duplicateHint?: ((project: ProjectConfig) => string | null) | null;
  }

  let {
    open,
    hosts,
    projects,
    preferredHostId = null,
    dropped = null,
    dropHover = false,
    onClose,
    onAdded,
    onJump,
    duplicateHint = null,
  }: Props = $props();

  const ID = 'add-project';

  let hostId = $state<string | null>(null);
  let path = $state('');
  let name = $state('');
  /** The name last offered for the folder, to tell it from one the user typed. */
  let nameSuggestion = '';
  let verdict = $state<FolderVerdict | null>(null);
  let saving = $state(false);
  let formError = $state<string | null>(null);
  let serverNameError = $state<string | null>(null);
  let dropNotice = $state<string | null>(null);

  let wasOpen = false;
  let lastDropSeq = -1;

  const host = $derived(hosts.find((h) => h.id === hostId) ?? null);
  const remote = $derived(folderSourceForHost(host) === 'remote');
  const canDropHere = $derived(localHostId(hosts) !== null);

  const nameError = $derived.by(() => {
    if (!path || verdict?.state === 'duplicate') return null;
    return serverNameError ?? validateProjectForm({ name, path }, projects, null).name ?? null;
  });
  const canAdd = $derived(Boolean(verdict?.canUse) && !nameError && !saving);

  function applyFolder(next: string) {
    name = nextProjectName(name, nameSuggestion, next);
    nameSuggestion = suggestProjectName(next);
    serverNameError = null;
    formError = null;
  }

  function takeDrop(folder: string) {
    const local = localHostId(hosts);
    if (!local) {
      dropNotice =
        'A dropped folder is on this computer, but none of your hosts runs here. Choose the folder on its host instead.';
      return;
    }
    dropNotice = null;
    hostId = local;
    path = folder;
    applyFolder(folder);
  }

  // Start fresh each time the dialog opens, then take a folder that was dropped.
  $effect(() => {
    const isOpen = open;
    const drop = dropped;
    untrack(() => {
      if (isOpen && !wasOpen) {
        hostId = defaultFolderHostId(hosts, preferredHostId);
        path = '';
        name = '';
        nameSuggestion = '';
        verdict = null;
        saving = false;
        formError = null;
        serverNameError = null;
        dropNotice = null;
        lastDropSeq = -1;
        void tick().then(() => document.getElementById(`${ID}-choose`)?.focus());
      }
      wasOpen = isOpen;
      if (isOpen && drop && drop.seq !== lastDropSeq) {
        lastDropSeq = drop.seq;
        takeDrop(drop.path);
      }
    });
  });

  function handleHostChange() {
    // A path only means something on the host it was chosen on.
    path = '';
    applyFolder('');
    dropNotice = null;
  }

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!canAdd) return;
    saving = true;
    formError = null;
    serverNameError = null;
    try {
      const snapshot = await createProject({ name: name.trim(), path });
      const added = findProjectByFolder(path, snapshot.projects);
      if (added) onAdded(added);
      else onClose();
    } catch (err) {
      const failure = parseCommandError(err);
      serverNameError = failure.fields.name ?? null;
      formError = serverNameError ? null : (failure.fields.path ?? failure.message);
    } finally {
      saving = false;
    }
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (!open || !matchesShortcut(e, 'newProject.close')) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  }
</script>

<svelte:window onkeydowncapture={handleWindowKeydown} />

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4" onclick={onClose}>
    <div
      class="iris-float relative flex max-h-full w-full max-w-lg flex-col p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="{ID}-title"
      tabindex="-1"
      data-add-project
      data-folder-drop={canDropHere ? 'dialog' : undefined}
      onclick={(e) => e.stopPropagation()}
    >
      {#if dropHover}
        <div
          class="iris-drag-overlay pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl text-sm font-medium"
        >
          Drop the folder to choose it
        </div>
      {/if}

      <div class="mb-1 flex items-center justify-between">
        <h2 id="{ID}-title" class="text-sm font-semibold iris-ink">New project</h2>
        <button
          type="button"
          class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim"
          aria-label="Close"
          onclick={onClose}
        >
          ×
        </button>
      </div>
      <p class="mb-4 text-xs leading-relaxed iris-muted">
        A project is a named folder. Sessions that work in that folder, or below it, are grouped under
        the project's name.
      </p>

      <form class="min-h-0 space-y-3.5 overflow-y-auto text-xs" onsubmit={handleSubmit}>
        {#if hosts.length > 1}
          <label class="block space-y-1">
            <span class="text-scaled-[11px] font-medium iris-muted">Folder is on</span>
            <select
              bind:value={hostId}
              class="iris-input w-full px-2.5 py-2 text-xs"
              disabled={saving}
              onchange={handleHostChange}
            >
              {#each hosts as h (h.id)}
                <option value={h.id}>
                  {h.name}{folderSourceForHost(h) === 'native' ? ' (this computer)' : ''}
                </option>
              {/each}
            </select>
          </label>
        {/if}

        <div class="space-y-1">
          <span class="block text-scaled-[11px] font-medium iris-muted">
            Folder{remote && hosts.length === 1 ? ` on ${host?.name}` : ''}
          </span>
          <FolderChooser
            {host}
            bind:path
            idPrefix={ID}
            {projects}
            pickerTitle="Choose the project folder"
            prominent
            disabled={saving}
            onChange={applyFolder}
            onVerdict={(v) => (verdict = v)}
            {onJump}
            {duplicateHint}
          />
          {#if dropNotice}
            <p class="text-scaled-[11px] leading-relaxed" style="color: var(--warn-ink);" role="alert">{dropNotice}</p>
          {:else if !path && canDropHere && !remote}
            <p class="compact:hidden text-scaled-[11px] leading-relaxed iris-dim">
              You can also drag a folder here from your file manager.
            </p>
          {/if}
        </div>

        <div class="space-y-1">
          <label class="block text-scaled-[11px] font-medium iris-muted" for="{ID}-name">Display name</label>
          <input
            id="{ID}-name"
            type="text"
            class="iris-input w-full px-2.5 py-2 text-xs"
            placeholder={path ? suggestProjectName(path) : 'Filled in from the folder name'}
            aria-invalid={nameError ? 'true' : undefined}
            aria-describedby={nameError ? `${ID}-name-error` : undefined}
            disabled={saving}
            bind:value={name}
            oninput={() => (serverNameError = null)}
          />
          {#if nameError}
            <p id="{ID}-name-error" class="text-scaled-[11px] leading-relaxed" style="color: var(--err-ink);" role="alert">
              {nameError}
            </p>
          {/if}
        </div>

        {#if formError}
          <p class="iris-tint-err rounded-lg px-3 py-2 text-scaled-[11px]" role="alert">{formError}</p>
        {/if}

        <!-- The form scrolls in a small window; its buttons stay in sight. -->
        <div class="flex items-center justify-end gap-2 pt-1" data-form-actions>
          <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={onClose}>Cancel</button>
          <button type="submit" class="iris-btn-primary px-3.5 py-1.5 text-xs disabled:opacity-50" disabled={!canAdd}>
            {saving ? 'Adding…' : 'Add project'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}
