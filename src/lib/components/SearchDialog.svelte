<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import {
    MAX_MESSAGES,
    MIN_MESSAGE_QUERY,
    actionResults,
    chatResults,
    hitAuthor,
    hitRows,
    isShortcutAction,
    unsearchedNotes,
    type AgentOutcome,
    type ChatResult,
    type SearchAction,
  } from '../globalSearch';
  import { searchMessages } from '../ipc';
  import { snippetParts } from '../messageSearch';
  import { formatRelativeTime } from '../sessions';
  import type { SettingsSection } from '../settings/sections';
  import { searchSettings, type SettingsSearchResult } from '../settings/settingsSearch';
  import { matchesShortcut } from '../shortcuts';
  import { viewport } from '../compactViewport.svelte';
  import type { AgentConfig, HostConfig, SessionSummary } from '../types';
  import SidebarIcon from './SidebarIcon.svelte';

  /**
   * One search box over the window: chats by name, words inside messages, actions and
   * settings. Mounted only while open. Each agent is asked on its own, so a slow or
   * unreachable machine never holds back the others, and one that could not be searched is
   * named instead of looking like no result.
   */
  interface Props {
    /** What the box starts with (the words typed in the sidebar's search). */
    initialQuery?: string;
    hosts: readonly HostConfig[];
    agents: readonly AgentConfig[];
    /** The loaded sessions of every host. */
    sessions: readonly SessionSummary[];
    actions: readonly SearchAction[];
    onOpenChat: (chat: ChatResult) => void;
    onOpenSetting: (result: SettingsSearchResult) => void;
    onClose: () => void;
  }

  let { initialQuery = '', hosts, agents, sessions, actions, onOpenChat, onOpenSetting, onClose }: Props = $props();

  const SEARCH_DELAY_MS = 250;
  const MAX_SETTINGS = 5;

  let query = $state(untrack(() => initialQuery));
  let outcomes = $state.raw<ReadonlyMap<string, AgentOutcome>>(new Map());
  // The pages of Settings are a part of the app of their own, loaded when first needed.
  let settingsPages = $state.raw<typeof import('../settings/sections') | null>(null);
  const sections = $derived<readonly SettingsSection[]>(settingsPages?.settingsSections(viewport.compact) ?? []);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);

  const words = $derived(query.trim());
  const searchesMessages = $derived(words.length >= MIN_MESSAGE_QUERY && agents.length > 0);
  const pending = $derived(
    searchesMessages && agents.some((a) => (outcomes.get(a.id)?.state ?? 'pending') === 'pending'),
  );

  const hits = $derived(searchesMessages ? hitRows(outcomes, agents, sessions) : []);
  const allMessages = $derived(hits.filter((hit) => hit.message !== null));
  const messages = $derived(allMessages.slice(0, MAX_MESSAGES));
  const chats = $derived(chatResults(words, sessions, hits));
  const foundActions = $derived(actionResults(words, actions));
  const settings = $derived(
    searchSettings(words, sections).filter((r) => r.kind !== 'shortcut').slice(0, MAX_SETTINGS),
  );
  const notes = $derived(searchesMessages ? unsearchedNotes(outcomes, agents, hosts) : []);

  const rowKeys = $derived([
    ...chats.map((r) => r.key),
    ...messages.map((r) => r.key),
    ...foundActions.map((r) => r.key),
    ...settings.map((r) => r.key),
  ]);
  /** The row Enter opens. It stays on its row when results arrive above it. */
  let activeKey = $state<string | null>(null);
  $effect(() => {
    const first = rowKeys[0] ?? null;
    const current = untrack(() => activeKey);
    if (current === null || !rowKeys.includes(current)) activeKey = first;
  });

  onMount(() => {
    const returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputEl?.focus();
    inputEl?.select();
    void import('../settings/sections').then((m) => (settingsPages = m));
    // A page that finishes loading underneath, such as Settings, may ask for the focus.
    const takeBack = (e: FocusEvent) => {
      if (e.target !== inputEl) inputEl?.focus();
    };
    document.addEventListener('focusin', takeBack);
    return () => {
      document.removeEventListener('focusin', takeBack);
      // Whatever was chosen may have taken the focus already.
      if (document.activeElement === document.body && returnTo?.isConnected) returnTo.focus();
    };
  });

  // Read once per search, so a change of the configuration does not start it over.
  const agentIds = $derived(agents.map((a) => a.id).join('\n'));
  $effect(() => {
    const q = words;
    const ids = agentIds ? agentIds.split('\n') : [];
    // The last answers are not about these words any more. Machines that could not be searched
    // stay named until they answer again, so the note does not flicker while typing.
    outcomes = new Map(
      [...untrack(() => outcomes)].filter(
        ([, o]) => o.state === 'failed' || (o.state === 'done' && !o.result.supported),
      ),
    );
    if (q.length < MIN_MESSAGE_QUERY) return;
    let cancelled = false;
    const settle = (id: string, outcome: AgentOutcome) => {
      if (!cancelled) outcomes = new Map(outcomes).set(id, outcome);
    };
    const timer = setTimeout(() => {
      for (const id of ids) {
        searchMessages(id, q).then(
          (result) => settle(id, { state: 'done', result }),
          (err) => settle(id, { state: 'failed', reason: err instanceof Error ? err.message : String(err) }),
        );
      }
    }, SEARCH_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  /** Close first: the choice may move the focus or open a page of its own. */
  function choose(run: () => void) {
    onClose();
    void tick().then(run);
  }

  function openActive() {
    const chat = [...chats, ...messages].find((r) => r.key === activeKey);
    if (chat) return choose(() => onOpenChat(chat));
    const action = foundActions.find((r) => r.key === activeKey);
    if (action) return choose(action.run);
    const setting = settings.find((r) => r.key === activeKey);
    if (setting) choose(() => onOpenSetting(setting));
  }

  /** A press anywhere but in the input leaves the focus there, so the keys keep working. */
  function keepFocus(e: MouseEvent) {
    if (e.target !== inputEl) e.preventDefault();
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'Escape' || matchesShortcut(e, 'app.focusSearch')) {
      // Settings or a drawer underneath stays open.
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (rowKeys.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const at = activeKey === null ? -1 : rowKeys.indexOf(activeKey);
      activeKey = rowKeys[(at + step + rowKeys.length) % rowKeys.length];
      void tick().then(() =>
        listEl?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }),
      );
    } else if (e.key === 'Enter') {
      e.preventDefault();
      openActive();
    } else if (e.key === 'Tab') {
      // The box is the only stop: the arrow keys move through the results.
      e.preventDefault();
    } else if (actions.some((action) => isShortcutAction(action) && matchesShortcut(e, action.id))) {
      // The shortcut itself is handled by the window.
      onClose();
    }
  }
</script>

{#snippet heading(id: string, text: string)}
  <div id="search-group-{id}" class="px-3 pb-1 pt-2.5 text-scaled-[11px] font-medium iris-dim">{text}</div>
{/snippet}

{#snippet row(key: string, open: () => void, body: Snippet)}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    id="search-row-{rowKeys.indexOf(key)}"
    role="option"
    tabindex="-1"
    aria-selected={key === activeKey}
    data-search-result={key}
    class="iris-row flex cursor-pointer items-center gap-3 px-3 py-2 {key === activeKey ? 'iris-row-selected' : ''}"
    onpointermove={() => (activeKey = key)}
    onclick={() => choose(open)}
  >
    {@render body()}
  </div>
{/snippet}

{#snippet chatRow(chat: ChatResult)}
  {#snippet body()}
    <SidebarIcon name="chat" size={14} class="shrink-0 iris-dim" />
    <span class="min-w-0 flex-1">
      <span class="block truncate text-scaled-[13px] font-medium iris-ink">{chat.title}</span>
      <span class="mt-0.5 block truncate text-xs iris-muted">
        {#if chat.message}{hitAuthor(chat)}: {#each snippetParts(chat.message.snippet) as part}{#if part.match}<mark class="iris-search-mark">{part.text}</mark>{:else}{part.text}{/if}{/each}{:else}{chat.agentName}{/if}
      </span>
    </span>
    <span class="shrink-0 text-right text-scaled-[11px] iris-dim">
      {#if chat.archived}<span class="mr-1.5">Archived</span>{/if}{#if chat.lastActive}{formatRelativeTime(chat.lastActive)}{/if}
    </span>
  {/snippet}
  {@render row(chat.key, () => onOpenChat(chat), body)}
{/snippet}

{#snippet plainRow(key: string, icon: 'sliders' | 'chevron', label: string, detail: string, open: () => void)}
  {#snippet body()}
    <SidebarIcon name={icon} size={14} class="shrink-0 iris-dim" />
    <span class="min-w-0 flex-1 truncate text-scaled-[13px] iris-ink compact:whitespace-normal">{label}</span>
    <span class="max-w-[45%] shrink-0 truncate text-scaled-[11px] iris-dim">{detail}</span>
  {/snippet}
  {@render row(key, open, body)}
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  class="iris-modal-backdrop fixed inset-0 z-[70] flex items-start justify-center px-4 pb-4 pt-[12vh] compact:px-2 compact:pt-[max(0.5rem,env(safe-area-inset-top))]"
  data-search-backdrop
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
  onmousedown={keepFocus}
  onkeydown={handleKeydown}
>
  <div
    class="iris-float flex max-h-full w-full max-w-[760px] flex-col overflow-hidden"
    role="dialog"
    aria-modal="true"
    aria-label="Search"
    data-search-dialog
  >
    <div class="flex shrink-0 items-center gap-2 px-5 compact:px-4">
      <input
        bind:this={inputEl}
        bind:value={query}
        type="text"
        role="combobox"
        placeholder="Search chats, messages, settings and actions"
        aria-label="Search chats, messages, settings and actions"
        aria-autocomplete="list"
        aria-expanded={rowKeys.length > 0}
        aria-controls="search-results"
        aria-activedescendant={activeKey ? `search-row-${rowKeys.indexOf(activeKey)}` : undefined}
        autocomplete="off"
        spellcheck="false"
        class="min-w-0 flex-1 bg-transparent py-3.5 text-base iris-ink placeholder:opacity-55 focus:outline-none"
        oninput={() => (activeKey = null)}
      />
      <button
        type="button"
        tabindex="-1"
        class="iris-wash-hover hidden size-10 shrink-0 place-items-center rounded-lg iris-dim compact:grid"
        aria-label="Close search"
        onclick={onClose}
      >
        <SidebarIcon name="close" size={14} />
      </button>
    </div>

    <div
      bind:this={listEl}
      id="search-results"
      role="listbox"
      aria-label="Search results"
      class="iris-hairline-t min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
    >
      {#if chats.length > 0}
        <div role="group" aria-labelledby="search-group-chats">
          {@render heading('chats', 'Chats')}
          {#each chats as chat (chat.key)}{@render chatRow(chat)}{/each}
        </div>
      {/if}
      {#if messages.length > 0}
        <div role="group" aria-labelledby="search-group-messages">
          {@render heading('messages', 'In your messages')}
          {#each messages as chat (chat.key)}{@render chatRow(chat)}{/each}
          {#if allMessages.length > messages.length}
            <p class="px-3 py-1.5 text-scaled-[11px] iris-dim">
              Showing {messages.length} of {allMessages.length}. Add a word to narrow the search.
            </p>
          {/if}
        </div>
      {/if}
      {#if foundActions.length > 0}
        <div role="group" aria-labelledby="search-group-actions">
          {@render heading('actions', 'Actions')}
          {#each foundActions as action (action.key)}
            {@render plainRow(action.key, 'chevron', action.label, viewport.touch ? '' : action.keys, action.run)}
          {/each}
        </div>
      {/if}
      {#if settings.length > 0}
        <div role="group" aria-labelledby="search-group-settings">
          {@render heading('settings', 'Settings')}
          {#each settings as result (result.key)}
            {@render plainRow(result.key, 'sliders', result.label, result.detail, () => onOpenSetting(result))}
          {/each}
        </div>
      {/if}
      {#if rowKeys.length === 0 && !pending}
        <p class="px-3 py-6 text-center text-xs [overflow-wrap:anywhere] iris-muted">Nothing found for “{words}”.</p>
      {/if}
    </div>

    {#if pending || notes.length > 0}
      <div class="iris-hairline-t max-h-28 shrink-0 space-y-1 overflow-y-auto px-5 py-2 text-scaled-[11px] iris-muted compact:px-4">
        {#if pending}<p data-search-pending>Searching messages…</p>{/if}
        {#each notes as note (note)}
          <p class="flex items-start gap-1.5 [overflow-wrap:anywhere]" data-search-note>
            <SidebarIcon name="warning" size={12} class="mt-px shrink-0" />
            <span>{note}</span>
          </p>
        {/each}
      </div>
    {/if}
    <p class="sr-only" role="status">
      {#if words && !pending}
        {rowKeys.length} result{rowKeys.length === 1 ? '' : 's'}. {notes.join(' ')}
      {/if}
    </p>
  </div>
</div>
