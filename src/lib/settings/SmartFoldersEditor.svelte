<script lang="ts">
  import { tick } from 'svelte';
  import { normalizeSmartFolder } from '../smartFolders';
  import type { SmartFolderRule } from '../types';

  let { folders, onSave }: {
    folders: SmartFolderRule[];
    onSave: (next: SmartFolderRule[]) => void | Promise<void>;
  } = $props();

  let draft = $state<SmartFolderRule | null>(null);
  let saving = $state(false);
  let error = $state('');
  let nameInput = $state<HTMLInputElement>();
  let addButton: HTMLButtonElement;
  let opener: HTMLButtonElement;

  async function edit(button: HTMLButtonElement, folder?: SmartFolderRule) {
    opener = button;
    error = '';
    draft = folder ? { ...folder } : {
      id: crypto.getRandomValues(new Uint32Array(4)).join('-'),
      name: '', titlePrefix: '', alsoShowInRegular: false, open: false,
    };
    await tick();
    nameInput?.focus();
  }

  async function closeEditor() {
    draft = null;
    error = '';
    await tick();
    (opener?.isConnected ? opener : addButton)?.focus();
  }

  async function save(next: SmartFolderRule[]) {
    if (saving) return;
    saving = true;
    error = '';
    try {
      await onSave(next);
    } catch (err) {
      error = `Could not save Smart Folders. ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      saving = false;
    }
    if (!error) await closeEditor();
  }

  function submit() {
    if (!draft) return;
    const rule = normalizeSmartFolder(draft);
    if (!rule) {
      error = 'Enter a folder name and a session title prefix.';
      return;
    }
    void save(folders.some((f) => f.id === rule.id)
      ? folders.map((f) => f.id === rule.id ? { ...f, ...rule, open: f.open } : f)
      : [...folders, rule]);
  }
</script>

<section class="iris-card space-y-3 px-4 py-3.5 text-xs" aria-label="Smart Folders">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="min-w-[12rem] flex-1">
      <h2 class="text-[13px] font-medium iris-ink">Smart Folders</h2>
      <p class="mt-0.5 leading-relaxed iris-muted">Collect sessions across projects by the start of their titles.</p>
    </div>
    <button type="button" class="iris-control px-2.5 py-1.5" disabled={!!draft || saving}
      bind:this={addButton} onclick={(e) => edit(e.currentTarget)}>Add folder</button>
  </div>

  {#each folders as folder (folder.id)}
    <div class="iris-hairline-t flex flex-wrap items-center gap-2 pt-3">
      <div class="min-w-[8rem] flex-1 [overflow-wrap:anywhere]">
        <div class="font-medium iris-ink">{folder.name}</div>
        <div class="mt-0.5 iris-muted">Starts with <code>{folder.titlePrefix}</code>
          · {folder.alsoShowInRegular ? 'Also in regular sessions' : 'Folder only'}</div>
      </div>
      <button class="iris-control px-2.5 py-1" type="button" disabled={!!draft || saving}
        aria-label="Edit {folder.name}" onclick={(e) => edit(e.currentTarget, folder)}>Edit</button>
      <button class="iris-control px-2.5 py-1" type="button" disabled={!!draft || saving}
        aria-label="Remove {folder.name}" title="Remove this rule and keep all sessions"
        onclick={() => save(folders.filter((f) => f.id !== folder.id))}>Remove</button>
    </div>
  {/each}

  {#if draft}
    <form class="iris-hairline-t space-y-3 pt-3" onsubmit={(e) => { e.preventDefault(); submit(); }}>
      <div class="grid gap-3 sm:grid-cols-2">
        <label>Folder name
          <input class="iris-input mt-1 block w-full px-2.5 py-1.5" bind:this={nameInput}
            bind:value={draft.name} required disabled={saving} />
        </label>
        <label>Session title starts with
          <input class="iris-input mt-1 block w-full px-2.5 py-1.5"
            bind:value={draft.titlePrefix} required disabled={saving} />
        </label>
      </div>
      <label class="flex items-center gap-2">
        <input type="checkbox" bind:checked={draft.alsoShowInRegular} disabled={saving}
          aria-describedby="smart-folder-help" />
        Also show in regular sessions
      </label>
      <p id="smart-folder-help" class="leading-relaxed iris-muted">When off, matching sessions appear in this folder instead of the regular list. You can still find them in search.</p>
      <div class="flex justify-end gap-2">
        <button class="iris-control px-3 py-1.5" type="button" disabled={saving} onclick={closeEditor}>Cancel</button>
        <button class="iris-btn-primary px-3 py-1.5" type="submit" disabled={saving}>Save</button>
      </div>
    </form>
  {/if}
  {#if error}
    <p role="alert" class="text-[var(--err-ink)] [overflow-wrap:anywhere]">{error}</p>
  {/if}
</section>
