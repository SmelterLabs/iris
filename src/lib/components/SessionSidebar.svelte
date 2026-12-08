<script lang="ts">
  import {
    filterSessions,
    formatModelBadge,
    formatRelativeTime,
    organizeSessions,
  } from '../sessions';
  import type {
    AgentConfig,
    AgentFetchError,
    GroupByDial,
    HostConfig,
    OrderByDial,
    OrderDirection,
    SessionDensity,
    SessionSummary,
  } from '../types';

  interface Props {
    hosts: HostConfig[];
    agents: AgentConfig[];
    sessions: SessionSummary[];
    errors: AgentFetchError[];
    loading: boolean;
    selectedSessionKey: string | null;
    hostFilter: string | null;
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
    searchInput?: HTMLInputElement | null;
    onSelectSession: (session: SessionSummary) => void;
    onNewSession: (preset?: { agentId?: string; projectPath?: string }) => void;
    onRefresh: () => void;
    onHostFilterChange: (hostId: string | null) => void;
    onDialsChange: (next: {
      groupBy: GroupByDial;
      orderBy: OrderByDial;
      orderDirection: OrderDirection;
      density: SessionDensity;
    }) => void;
    onPinToggle: (session: SessionSummary) => Promise<void>;
    onRename: (session: SessionSummary, title: string) => Promise<void>;
    onFork: (session: SessionSummary) => Promise<void>;
    onArchiveToggle: (session: SessionSummary) => Promise<void>;
    onDelete: (session: SessionSummary) => Promise<void>;
  }

  let {
    hosts,
    agents,
    sessions,
    errors,
    loading,
    selectedSessionKey,
    hostFilter,
    groupBy,
    orderBy,
    orderDirection,
    density,
    searchInput = $bindable(null),
    onSelectSession,
    onNewSession,
    onRefresh,
    onHostFilterChange,
    onDialsChange,
    onPinToggle,
    onRename,
    onFork,
    onArchiveToggle,
    onDelete,
  }: Props = $props();

  const GROUP_PREVIEW_LIMIT = 6;

  let agentFilter = $state<string | null>(null);
  let search = $state('');
  let showArchived = $state(false);
  let hideAutomated = $state(true);
  let viewMenuOpen = $state(false);

  let collapsedGroups = $state<Record<string, boolean>>({});
  let expandedGroups = $state<Record<string, boolean>>({});
  let renamingKey = $state<string | null>(null);
  let renameDraft = $state('');
  let busyKey = $state<string | null>(null);
  let contextMenu = $state<{ x: number; y: number; session: SessionSummary } | null>(null);

  const visibleAgents = $derived(
    hostFilter ? agents.filter((a) => a.hostId === hostFilter) : agents,
  );

  const filtered = $derived(
    filterSessions(sessions, {
      hostId: hostFilter,
      agentId: agentFilter,
      search,
      showArchived,
      hideAutomated,
    }),
  );

  // Zone 1: Active / Needs Attention (running or waiting for approval) — always floats to top
  const activeSessions = $derived(
    filtered.filter((s) => s.status === 'needs_approval' || s.status === 'running'),
  );
  const activeKeys = $derived(new Set(activeSessions.map((s) => sessionKey(s))));

  // Zone 2: Pinned — always visible together at the top, never buried in folders
  const pinnedSessions = $derived(
    filtered.filter((s) => s.pinned && !activeKeys.has(sessionKey(s))),
  );
  const pinnedKeys = $derived(new Set(pinnedSessions.map((s) => sessionKey(s))));

  // Zone 3: Workspace groups (everything not already surfaced in Active or Pinned)
  const remainingSessions = $derived(
    filtered.filter((s) => !activeKeys.has(sessionKey(s)) && !pinnedKeys.has(sessionKey(s))),
  );

  const groups = $derived(
    organizeSessions(remainingSessions, {
      groupBy,
      orderBy,
      direction: orderDirection,
    }),
  );

  const hasCustomView = $derived(
    Boolean(hostFilter || showArchived || !hideAutomated || groupBy !== 'project' || orderBy !== 'updated' || orderDirection !== 'desc'),
  );

  function sessionKey(s: SessionSummary): string {
    return `${s.agentId}:${s.id}`;
  }

  function updateView(partial: Partial<{
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
  }>) {
    onDialsChange({
      groupBy: partial.groupBy ?? groupBy,
      orderBy: partial.orderBy ?? orderBy,
      orderDirection: partial.orderDirection ?? orderDirection,
      density: partial.density ?? density,
    });
  }

  function toggleGroup(key: string) {
    collapsedGroups = { ...collapsedGroups, [key]: !collapsedGroups[key] };
  }

  function expandGroupAll(key: string) {
    expandedGroups = { ...expandedGroups, [key]: !expandedGroups[key] };
  }

  function beginRename(session: SessionSummary) {
    contextMenu = null;
    renamingKey = sessionKey(session);
    renameDraft = session.title;
  }

  async function commitRename(session: SessionSummary) {
    const trimmed = renameDraft.trim();
    renamingKey = null;
    if (!trimmed || trimmed === session.title) return;
    busyKey = sessionKey(session);
    try {
      await onRename(session, trimmed);
    } finally {
      busyKey = null;
    }
  }

  async function runAction(session: SessionSummary, fn: () => Promise<void>) {
    contextMenu = null;
    busyKey = sessionKey(session);
    try {
      await fn();
    } finally {
      busyKey = null;
    }
  }

  function openContextMenu(e: MouseEvent, session: SessionSummary) {
    e.preventDefault();
    viewMenuOpen = false;
    contextMenu = {
      x: Math.min(e.clientX, window.innerWidth - 170),
      y: Math.min(e.clientY, window.innerHeight - 190),
      session,
    };
  }

  function statusDotClass(status: SessionSummary['status']): string {
    switch (status) {
      case 'needs_approval':
        return 'bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.9)]';
      case 'running':
        return 'bg-indigo-400 animate-pulse';
      case 'error':
        return 'bg-red-500';
      case 'archived':
        return 'bg-zinc-600';
      default:
        return 'bg-zinc-600/60';
    }
  }

  function quickNewForGroup(groupKey: string, sample: SessionSummary | undefined) {
    if (groupBy === 'agent' && sample) {
      onNewSession({ agentId: sample.agentId });
    } else if (groupBy === 'project' && sample?.cwd) {
      onNewSession({ projectPath: sample.cwd, agentId: agentFilter ?? undefined });
    } else {
      onNewSession({ agentId: agentFilter ?? undefined });
    }
  }

  function visibleSlice(groupKey: string, list: SessionSummary[]): SessionSummary[] {
    if (search.trim() || groupBy === 'none' || expandedGroups[groupKey]) {
      return list;
    }
    return list.slice(0, GROUP_PREVIEW_LIMIT);
  }
</script>

<svelte:window
  onclick={() => {
    contextMenu = null;
    viewMenuOpen = false;
  }}
/>

{#snippet sessionRow(s: SessionSummary, omitGroupMeta: boolean)}
  {@const key = sessionKey(s)}
  {@const isSelected = selectedSessionKey === key}
  {@const modelBadge = formatModelBadge(s.model)}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="group relative cursor-pointer rounded-md px-2 transition {density === 'compact'
      ? 'py-1'
      : 'py-1.5'} {isSelected
      ? 'bg-indigo-500/20 text-zinc-50 ring-1 ring-inset ring-indigo-500/40'
      : 'text-zinc-300 hover:bg-zinc-900/90 hover:text-zinc-100'} {busyKey === key
      ? 'opacity-50'
      : ''}"
    onclick={() => onSelectSession(s)}
    oncontextmenu={(e) => openContextMenu(e, s)}
  >
    <!-- Line 1: Status dot + Title + Time / Hover actions -->
    <div class="flex items-center gap-1.5">
      <span
        class="h-1.5 w-1.5 shrink-0 rounded-full {statusDotClass(s.status)}"
        title={s.status}
      ></span>

      {#if renamingKey === key}
        <!-- svelte-ignore a11y_autofocus -->
        <input
          autofocus
          bind:value={renameDraft}
          class="min-w-0 flex-1 rounded border border-indigo-500 bg-zinc-950 px-1.5 py-0.5 text-xs text-zinc-100 focus:outline-none"
          onclick={(e) => e.stopPropagation()}
          onblur={() => commitRename(s)}
          onkeydown={(e) => {
            if (e.key === 'Enter') commitRename(s);
            if (e.key === 'Escape') renamingKey = null;
          }}
        />
      {:else}
        <span
          class="min-w-0 flex-1 truncate text-[12.5px] {isSelected ? 'font-medium text-white' : 'text-zinc-200'}"
          title={s.title}
        >
          {s.title}
        </span>
      {/if}

      <span class="shrink-0 font-mono text-[10px] text-zinc-500 group-hover:hidden">
        {formatRelativeTime(s.updatedAt)}
      </span>

      <!-- Hover Quick Actions -->
      <div
        class="hidden shrink-0 items-center gap-0.5 group-hover:flex"
        onclick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          class="rounded px-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-amber-300"
          title={s.pinned ? 'Unpin' : 'Pin'}
          onclick={() => runAction(s, () => onPinToggle(s))}
        >
          {s.pinned ? '★' : '☆'}
        </button>
        <button
          type="button"
          class="rounded px-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          title={s.archived ? 'Unarchive' : 'Archive'}
          onclick={() => runAction(s, () => onArchiveToggle(s))}
        >
          ▤
        </button>
        <button
          type="button"
          class="rounded px-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          title="More actions"
          onclick={(e) => openContextMenu(e, s)}
        >
          ⋯
        </button>
      </div>
    </div>

    <!-- Line 2 (quiet metadata, hidden in compact mode; omits redundant group label) -->
    {#if density === 'comfortable'}
      <div class="mt-0.5 flex items-center gap-1.5 truncate pl-3 text-[10.5px] text-zinc-500">
        {#if !(omitGroupMeta && groupBy === 'agent')}
          <span class="inline-flex shrink-0 items-center gap-1" style="color: {s.agentColor};">
            <span class="h-1.5 w-1.5 rounded-full" style="background-color: {s.agentColor};"></span>
            {s.agentName}
          </span>
        {/if}

        {#if !(omitGroupMeta && groupBy === 'project') && s.projectName}
          <span class="truncate text-zinc-400">{s.projectName}</span>
        {/if}

        {#if s.gitBranch}
          <span class="truncate font-mono text-[10px] text-zinc-500">· {s.gitBranch}</span>
        {/if}

        {#if modelBadge}
          <span class="ml-auto shrink-0 truncate font-mono text-[9.5px] text-zinc-500">
            {modelBadge}
          </span>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<aside class="flex w-[310px] shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950">
  <!-- Lean 2-Row Top Bar (~76px) -->
  <div class="relative space-y-2 border-b border-zinc-800/80 p-2.5">
    <!-- Row 1: Search + View Popover + New -->
    <div class="flex items-center gap-1.5">
      <div class="relative min-w-0 flex-1">
        <input
          bind:this={searchInput}
          bind:value={search}
          type="text"
          placeholder="Search… (Ctrl+K)"
          class="w-full rounded-md border border-zinc-800 bg-zinc-900/90 px-2.5 py-1.5 pr-6 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
        />
        {#if search}
          <button
            type="button"
            class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded px-1 text-xs text-zinc-400 hover:text-zinc-200"
            onclick={() => (search = '')}
            title="Clear search"
          >
            ×
          </button>
        {/if}
      </div>

      <!-- Single Linear-style View/Display Popover Trigger -->
      <button
        type="button"
        class="relative shrink-0 rounded-md border px-2 py-1.5 text-xs transition {viewMenuOpen
          ? 'border-indigo-500/70 bg-indigo-950/50 text-indigo-200'
          : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'}"
        onclick={(e) => {
          e.stopPropagation();
          viewMenuOpen = !viewMenuOpen;
        }}
        title="Group, sort, and filter options"
      >
        View
        {#if hasCustomView}
          <span class="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-indigo-400"></span>
        {/if}
      </button>

      <button
        type="button"
        class="shrink-0 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
        onclick={() => onNewSession({ agentId: agentFilter ?? undefined })}
        title="New session (Ctrl+N)"
      >
        + New
      </button>
    </div>

    <!-- Row 2: 1-Click Agent Scope Bar -->
    <div class="flex items-center gap-1 overflow-x-auto pb-0.5 text-[11px] [scrollbar-width:none]">
      <button
        type="button"
        class="shrink-0 rounded-full px-2 py-0.5 transition {agentFilter === null
          ? 'bg-zinc-800 font-medium text-zinc-100'
          : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'}"
        onclick={() => (agentFilter = null)}
      >
        All
      </button>
      {#each visibleAgents as a (a.id)}
        <button
          type="button"
          class="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 transition {agentFilter === a.id
            ? 'bg-zinc-800 font-medium text-zinc-100 ring-1 ring-zinc-700'
            : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'}"
          onclick={() => (agentFilter = agentFilter === a.id ? null : a.id)}
        >
          <span class="h-1.5 w-1.5 rounded-full" style="background-color: {a.color};"></span>
          <span>{a.name}</span>
        </button>
      {/each}
    </div>

    <!-- Single Clean View Popover (Group / Sort / Host / Display) -->
    {#if viewMenuOpen}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="absolute left-2.5 right-2.5 top-12 z-40 space-y-3 rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-xs shadow-2xl"
        onclick={(e) => e.stopPropagation()}
      >
        <!-- Group by -->
        <div class="space-y-1">
          <div class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Group by
          </div>
          <div class="grid grid-cols-4 gap-1">
            {#each [
              { id: 'project', label: 'Project' },
              { id: 'agent', label: 'Agent' },
              { id: 'updated', label: 'Date' },
              { id: 'none', label: 'Flat' },
            ] as opt}
              <button
                type="button"
                class="rounded py-1 text-[11px] transition {groupBy === opt.id
                  ? 'bg-indigo-600 font-medium text-white'
                  : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'}"
                onclick={() => updateView({ groupBy: opt.id as GroupByDial })}
              >
                {opt.label}
              </button>
            {/each}
          </div>
        </div>

        <!-- Sort by -->
        <div class="space-y-1">
          <div class="flex items-center justify-between">
            <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Sort by
            </span>
            <button
              type="button"
              class="rounded bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
              onclick={() =>
                updateView({ orderDirection: orderDirection === 'desc' ? 'asc' : 'desc' })}
            >
              {orderDirection === 'desc' ? 'Newest / Z→A ↓' : 'Oldest / A→Z ↑'}
            </button>
          </div>
          <div class="grid grid-cols-3 gap-1">
            {#each [
              { id: 'updated', label: 'Updated' },
              { id: 'created', label: 'Created' },
              { id: 'title', label: 'Title' },
            ] as opt}
              <button
                type="button"
                class="rounded py-1 text-[11px] transition {orderBy === opt.id
                  ? 'bg-indigo-600 font-medium text-white'
                  : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'}"
                onclick={() => updateView({ orderBy: opt.id as OrderByDial })}
              >
                {opt.label}
              </button>
            {/each}
          </div>
        </div>

        <!-- Host scope -->
        {#if hosts.length > 1}
          <div class="space-y-1">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Host
            </div>
            <div class="flex flex-wrap gap-1">
              <button
                type="button"
                class="rounded px-2 py-0.5 text-[11px] transition {hostFilter === null
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'}"
                onclick={() => onHostFilterChange(null)}
              >
                All
              </button>
              {#each hosts as h}
                <button
                  type="button"
                  class="rounded px-2 py-0.5 text-[11px] transition {hostFilter === h.id
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'}"
                  onclick={() => {
                    onHostFilterChange(hostFilter === h.id ? null : h.id);
                    if (agentFilter && !agents.some((a) => a.id === agentFilter && a.hostId === h.id)) {
                      agentFilter = null;
                    }
                  }}
                >
                  {h.name}
                </button>
              {/each}
            </div>
          </div>
        {/if}

        <!-- Display Toggles -->
        <div class="space-y-1.5 border-t border-zinc-800/80 pt-2 text-[11px] text-zinc-300">
          <label class="flex cursor-pointer items-center justify-between">
            <span>Compact 1-line rows</span>
            <input
              type="checkbox"
              checked={density === 'compact'}
              onchange={(e) =>
                updateView({
                  density: (e.currentTarget as HTMLInputElement).checked
                    ? 'compact'
                    : 'comfortable',
                })}
              class="accent-indigo-500"
            />
          </label>
          <label class="flex cursor-pointer items-center justify-between">
            <span>Show archived</span>
            <input type="checkbox" bind:checked={showArchived} class="accent-indigo-500" />
          </label>
          <label class="flex cursor-pointer items-center justify-between">
            <span>Show bot / cron sessions</span>
            <input
              type="checkbox"
              checked={!hideAutomated}
              onchange={(e) => (hideAutomated = !(e.currentTarget as HTMLInputElement).checked)}
              class="accent-indigo-500"
            />
          </label>
        </div>

        <div class="flex items-center justify-between border-t border-zinc-800/80 pt-2">
          <button
            type="button"
            class="text-[11px] text-zinc-400 hover:text-zinc-200"
            onclick={() => {
              onRefresh();
              viewMenuOpen = false;
            }}
          >
            ↻ Refresh all hosts
          </button>
          {#if hasCustomView}
            <button
              type="button"
              class="text-[11px] text-indigo-400 hover:text-indigo-300"
              onclick={() => {
                onHostFilterChange(null);
                showArchived = false;
                hideAutomated = true;
                updateView({
                  groupBy: 'project',
                  orderBy: 'updated',
                  orderDirection: 'desc',
                });
              }}
            >
              Reset defaults
            </button>
          {/if}
        </div>
      </div>
    {/if}
  </div>

  <!-- Non-blocking Unreachable Agent Banner -->
  {#if errors.length > 0}
    <div class="border-b border-amber-500/30 bg-amber-950/30 px-2.5 py-1 text-[11px] text-amber-200/90">
      <div class="flex items-center justify-between gap-2">
        <span class="truncate">
          {errors.length} offline ({errors.map((e) => e.agentName).join(', ')})
        </span>
        <button type="button" class="shrink-0 underline hover:text-amber-100" onclick={onRefresh}>
          Retry
        </button>
      </div>
    </div>
  {/if}

  <!-- 4-Zone Scrollable Session List -->
  <div class="flex-1 overflow-y-auto px-2 py-2">
    {#if loading && sessions.length === 0}
      <div class="space-y-1.5 p-1">
        {#each [1, 2, 3, 4, 5, 6] as _}
          <div class="h-10 animate-pulse rounded-md bg-zinc-900/70"></div>
        {/each}
      </div>
    {:else if filtered.length === 0}
      <div class="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-4 text-center text-xs text-zinc-400">
        <p class="font-medium text-zinc-300">No matching sessions</p>
        <p class="mt-1 text-[11px] text-zinc-500">
          {sessions.length > 0
            ? 'Clear search or switch back to All agents.'
            : 'Click + New to start a session.'}
        </p>
        {#if search || agentFilter || hostFilter}
          <button
            type="button"
            class="mt-2 rounded bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
            onclick={() => {
              search = '';
              agentFilter = null;
              onHostFilterChange(null);
            }}
          >
            Show all
          </button>
        {/if}
      </div>
    {:else}
      <div class="space-y-3.5">
        <!-- ZONE 1: Active / Needs Attention (auto-hides when empty) -->
        {#if activeSessions.length > 0}
          <div>
            <div class="mb-1 flex items-center justify-between px-1.5 text-[10px] font-semibold uppercase tracking-wider text-amber-400/90">
              <span>Active</span>
              <span class="font-mono">{activeSessions.length}</span>
            </div>
            <div class="space-y-0.5">
              {#each activeSessions as s (sessionKey(s))}
                {@render sessionRow(s, false)}
              {/each}
            </div>
          </div>
        {/if}

        <!-- ZONE 2: Pinned (always at top) -->
        {#if pinnedSessions.length > 0}
          <div>
            <div class="mb-1 flex items-center justify-between px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              <span>Pinned</span>
              <span class="font-mono">{pinnedSessions.length}</span>
            </div>
            <div class="space-y-0.5">
              {#each pinnedSessions as s (sessionKey(s))}
                {@render sessionRow(s, false)}
              {/each}
            </div>
          </div>
        {/if}

        <!-- ZONE 3 & 4: Workspace Groups + Quiet History Shelf -->
        {#each groups as group (group.key)}
          {@const visible = visibleSlice(group.key, group.sessions)}
          {@const hiddenCount = group.sessions.length - visible.length}
          <div>
            {#if groupBy !== 'none'}
              <div class="group/hdr mb-0.5 flex items-center justify-between rounded px-1.5 py-0.5 hover:bg-zinc-900/60">
                <button
                  type="button"
                  class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400 hover:text-zinc-200"
                  onclick={() => toggleGroup(group.key)}
                >
                  <span class="text-[9px] text-zinc-500">
                    {collapsedGroups[group.key] ? '▸' : '▾'}
                  </span>
                  <span class="truncate">{group.label}</span>
                  <span class="font-mono text-[10px] font-normal text-zinc-600">
                    {group.sessions.length}
                  </span>
                </button>
                <button
                  type="button"
                  class="hidden rounded px-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 group-hover/hdr:block"
                  title="New session in {group.label}"
                  onclick={() => quickNewForGroup(group.key, group.sessions[0])}
                >
                  +
                </button>
              </div>
            {/if}

            {#if !collapsedGroups[group.key]}
              <div class="space-y-0.5">
                {#each visible as s (sessionKey(s))}
                  {@render sessionRow(s, true)}
                {/each}
              </div>

              {#if hiddenCount > 0}
                <button
                  type="button"
                  class="mt-1 w-full rounded px-2 py-1 text-left text-[11px] text-zinc-500 hover:bg-zinc-900/60 hover:text-zinc-300"
                  onclick={() => expandGroupAll(group.key)}
                >
                  Show {hiddenCount} older…
                </button>
              {:else if expandedGroups[group.key] && group.sessions.length > GROUP_PREVIEW_LIMIT && !search.trim()}
                <button
                  type="button"
                  class="mt-1 w-full rounded px-2 py-1 text-left text-[11px] text-zinc-500 hover:bg-zinc-900/60 hover:text-zinc-300"
                  onclick={() => expandGroupAll(group.key)}
                >
                  Show less
                </button>
              {/if}
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
</aside>

<!-- Right-click Context Menu -->
{#if contextMenu}
  {@const s = contextMenu.session}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed z-50 w-40 rounded-lg border border-zinc-800 bg-zinc-900 p-1 text-xs shadow-xl"
    style="left: {contextMenu.x}px; top: {contextMenu.y}px;"
    onclick={(e) => e.stopPropagation()}
  >
    <button
      type="button"
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => runAction(s, () => onPinToggle(s))}
    >
      <span>{s.pinned ? 'Unpin' : 'Pin'}</span>
      <span class="text-zinc-500">★</span>
    </button>
    <button
      type="button"
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => beginRename(s)}
    >
      <span>Rename</span>
      <span class="text-zinc-500">✎</span>
    </button>
    <button
      type="button"
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => runAction(s, () => onFork(s))}
    >
      <span>Fork session</span>
      <span class="text-zinc-500">⑂</span>
    </button>
    <button
      type="button"
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => runAction(s, () => onArchiveToggle(s))}
    >
      <span>{s.archived ? 'Unarchive' : 'Archive'}</span>
      <span class="text-zinc-500">▤</span>
    </button>
    <div class="my-1 border-t border-zinc-800"></div>
    <button
      type="button"
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-red-400 hover:bg-red-950/60"
      onclick={() => {
        if (window.confirm(`Delete session "${s.title}"?`)) {
          runAction(s, () => onDelete(s));
        } else {
          contextMenu = null;
        }
      }}
    >
      <span>Delete</span>
      <span>×</span>
    </button>
  </div>
{/if}
