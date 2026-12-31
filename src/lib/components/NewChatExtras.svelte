<script lang="ts">
  /**
   * Under the message box of an empty new chat: the saved requests and the ideas. A click
   * hands the text over to fill the box; nothing here sends.
   */
  import { tick } from 'svelte';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import { menuTarget, openContextMenu, type MenuEntry } from '../contextMenu.svelte';
  import {
    SAVED_REQUEST_NAME_MAX,
    ideasForChat,
    moveRequest,
    removeRequest,
    renameRequest,
    requestLabel,
  } from '../savedRequests';
  import type { SavedRequest } from '../types';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    /** The saved requests of this chat's project and of every project, in order. */
    requests: SavedRequest[];
    showIdeas: boolean;
    /** Whether this new chat has a project or folder selected. */
    hasFolder?: boolean;
    onFill: (text: string) => void;
    onChange: (update: (all: readonly SavedRequest[]) => SavedRequest[]) => void | Promise<void>;
    onHideIdeas: () => void;
  }

  let { requests, showIdeas, hasFolder = true, onFill, onChange, onHideIdeas }: Props = $props();

  const ideas = $derived(ideasForChat(hasFolder));

  let rootEl = $state<HTMLDivElement | null>(null);
  let renaming = $state<string | null>(null);
  let typedName = $state('');

  const scopeNote = (request: SavedRequest) =>
    request.projectPath ? 'Saved for this project only' : 'Saved for every project';

  async function focusRequest(id: string | undefined) {
    await tick();
    if (id) rootEl?.querySelector<HTMLElement>(`[data-saved-request="${CSS.escape(id)}"] button`)?.focus();
  }

  async function startRename(request: SavedRequest) {
    typedName = requestLabel(request);
    renaming = request.id;
    await tick();
    const input = rootEl?.querySelector<HTMLInputElement>('[data-rename-request]');
    // Safari does not focus a field on select().
    input?.focus();
    input?.select();
  }

  function finishRename(save: boolean, returnFocus: boolean) {
    const id = renaming;
    if (id === null) return;
    renaming = null;
    const name = typedName;
    if (save) void onChange((all) => renameRequest(all, id, name));
    if (returnFocus) void focusRequest(id);
  }

  async function remove(request: SavedRequest) {
    const confirmed = await confirmDialog({
      title: 'Remove saved request',
      message: `Remove ${quoteSubject(requestLabel(request), 'this request')}? The message you saved it from stays in its chat.`,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!confirmed) return;
    const index = requests.findIndex((r) => r.id === request.id);
    const next = requests[index + 1] ?? requests[index - 1];
    await onChange((all) => removeRequest(all, request.id));
    void focusRequest(next?.id);
  }

  function menu(request: SavedRequest): MenuEntry[] {
    const index = requests.findIndex((r) => r.id === request.id);
    const move = (step: -1 | 1) => async () => {
      await onChange((all) => moveRequest(all, requests, request.id, step));
      void focusRequest(request.id);
    };
    return [
      { id: 'rename', label: 'Rename', icon: 'pencil', run: () => startRename(request) },
      { id: 'move-earlier', label: 'Move earlier', disabled: index <= 0, run: move(-1) },
      { id: 'move-later', label: 'Move later', disabled: index >= requests.length - 1, run: move(1) },
      { id: 'remove', label: 'Remove', icon: 'trash', destructive: true, run: () => remove(request) },
    ];
  }

  function openMenu(event: MouseEvent, request: SavedRequest) {
    const button = event.currentTarget as HTMLElement;
    const box = button.getBoundingClientRect();
    openContextMenu({
      x: box.left,
      y: box.bottom + 4,
      items: menu(request),
      label: 'Saved request',
      viaKeyboard: event.detail === 0,
      opener: button,
    });
  }

  const CHIP =
    'iris-focus-ring max-w-full truncate py-1.5 text-left text-scaled-[12px] pointer-coarse:py-3 pointer-coarse:text-scaled-[13px]';
</script>

<div bind:this={rootEl} class="space-y-5 text-center">
  {#if requests.length > 0}
    <div role="group" aria-label="Saved requests" data-saved-requests>
      <p class="mb-2.5 text-scaled-[11px] iris-muted">Saved</p>
      <div class="flex flex-wrap justify-center gap-2">
        {#each requests as request (request.id)}
          {#if renaming === request.id}
            <input
              class="iris-input w-64 max-w-full px-3 py-1.5 text-scaled-[12px] compact:text-base"
              aria-label="Name of the saved request"
              maxlength={SAVED_REQUEST_NAME_MAX}
              data-rename-request
              bind:value={typedName}
              onblur={() => finishRename(true, false)}
              onkeydown={(e) => {
                if (e.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
                e.preventDefault();
                e.stopPropagation();
                finishRename(e.key === 'Enter', true);
              }}
            />
          {:else}
            <div
              class="iris-pill iris-request-pill group/request relative inline-flex max-w-full items-center"
              data-saved-request={request.id}
              use:menuTarget={{ label: 'Saved request', exclusive: true, items: () => menu(request) }}
            >
              <button
                type="button"
                class="{CHIP} inline-flex min-w-0 items-center gap-2 rounded-full pl-3 pr-6 pointer-coarse:pr-1"
                title={`${request.text.length > 600 ? `${request.text.slice(0, 600)}…` : request.text}\n\n${scopeNote(request)}. Click to put it in the message box.`}
                onclick={() => onFill(request.text)}
              >
                <SidebarIcon name="bookmark" size={11} class="iris-accent-ink fill-current" />
                <span class="truncate">{requestLabel(request)}</span>
              </button>
              <button
                type="button"
                class="iris-focus-ring absolute right-1 grid size-5 place-items-center rounded-full iris-muted opacity-0 focus-visible:opacity-100 group-hover/request:opacity-100 pointer-coarse:static pointer-coarse:size-11 pointer-coarse:opacity-100"
                aria-label={`Actions for ${requestLabel(request)}`}
                aria-haspopup="menu"
                title="Rename, move or remove"
                onclick={(e) => openMenu(e, request)}
              >
                <SidebarIcon name="kebab" size={12} />
              </button>
            </div>
          {/if}
        {/each}
      </div>
    </div>
  {/if}
  {#if showIdeas}
    <div role="group" aria-label="Ideas" data-ideas>
      <p class="mb-2.5 text-scaled-[11px] iris-muted">
        Ideas
        <button
          type="button"
          class="iris-focus-ring ml-1.5 rounded px-1 iris-accent-ink hover:underline pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          aria-label="Hide ideas"
          title="Turn the ideas off. Settings → Chat turns them back on."
          onclick={onHideIdeas}
        >Hide</button>
      </p>
      <div class="flex flex-wrap justify-center gap-2">
        {#each ideas as idea (idea.label)}
          <button
            type="button"
            class="iris-pill {CHIP} px-3"
            title={`${idea.text.trim()}\n\nClick to put it in the message box.`}
            onclick={() => onFill(idea.text)}
          >
            {idea.label}
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>
