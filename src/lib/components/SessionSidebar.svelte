<script lang="ts">
  import {
    collectUniqueProjects,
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
    onNewSession: () => void;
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

  let agentFilter = $state<string | null>(null);
  let projectFilter = $state<string | null>(null);
  let search = $state('');
  let pinnedOnly = $state(false);
  let showArchived = $state(false);
  let hideAutomated = $state(true);

  let collapsedGroups = $state<Record<string, boolean>>({});
  let renamingKey = $state<string | null>(null);
  let renameDraft = $state('');
  let busyKey = $state<string | null>(null);
  let contextMenu = $state<{ x: number; y: number; session: SessionSummary } | null>(null);

  const visibleAgents = $derived(
    hostFilter ? agents.filter((a) => a.hostId === hostFilter) : agents,
  );

  const uniqueProjects = $derived(collectUniqueProjects(sessions));

  const filtered = $derived(
    filterSessions(sessions, {
      hostId: hostFilter,
      agentId: agentFilter,
      projectName: projectFilter,
      search,
      pinnedOnly,
      showArchived,
      hideAutomated,
    }),
  );

  const groups = $derived(
    organizeSessions(filtered, {
      groupBy,
      orderBy,
      direction: orderDirection,
    }),
  );

  const hasActiveFilters = $derived(
    Boolean(hostFilter || agentFilter || projectFilter || search.trim() || pinnedOnly || showArchived),
  );

  function sessionKey(s: SessionSummary): string {
    return `${s.agentId}:${s.id}`;
  }

  function clearFilters() {
    onHostFilterChange(null);
    agentFilter = null;
    projectFilter = null;
    search = '';
    pinnedOnly = false;
    showArchived = false;
  }

  function updateGroupBy(val: GroupByDial) {
    onDialsChange({ groupBy: val, orderBy, orderDirection, density });
  }

  function updateOrderBy(val: OrderByDial) {
    onDialsChange({ groupBy, orderBy: val, orderDirection, density });
  }

  function toggleDirection() {
    onDialsChange({
      groupBy,
      orderBy,
      orderDirection: orderDirection === 'desc' ? 'asc' : 'desc',
      density,
    });
  }

  function toggleDensity() {
    onDialsChange({
      groupBy,
      orderBy,
      orderDirection,
      density: density === 'comfortable' ? 'compact' : 'comfortable',
    });
  }

  function toggleGroup(key: string) {
    collapsedGroups = { ...collapsedGroups, [key]: !collapsedGroups[key] };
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
    contextMenu = {
      x: Math.min(e.clientX, window.innerWidth - 170),
      y: Math.min(e.clientY, window.innerHeight - 190),
      session,
    };
  }

  function statusDotClass(status: SessionSummary['status']): string {
    switch (status) {
      case 'needs_approval':
        return 'bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.8)]';
      case 'running':
        return 'bg-indigo-400 animate-pulse';
      case 'error':
        return 'bg-red-500';
      case 'archived':
        return 'bg-zinc-600';
      default:
        return 'bg-zinc-600/70';
    }
  }
</script>

<svelte:window onclick={() => (contextMenu = null)} />

<aside class="flex w-[340px] shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950">
  <!-- Top Controls: Header + Search + Scope Filters + Two Dials -->
  <div class="space-y-2 border-b border-zinc-800/80 p-2.5">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <span class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Sessions
        </span>
        <span class="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
          {filtered.length}{#if filtered.length !== sessions.length}/{sessions.length}{/if}
        </span>
      </div>

      <div class="flex items-center gap-1">
        <button
          class="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          onclick={toggleDensity}
          title={density === 'comfortable' ? 'Switch to compact rows' : 'Switch to comfortable rows'}
        >
          {density === 'comfortable' ? 'Compact' : 'Airy'}
        </button>
        <button
          class="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
          onclick={onRefresh}
          disabled={loading}
          title="Refresh sessions across all hosts"
        >
          {loading ? '…' : '↻'}
        </button>
        <button
          class="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500"
          onclick={onNewSession}
          title="New session (Ctrl+N)"
        >
          + New
        </button>
      </div>
    </div>

    <!-- Search box -->
    <div class="relative">
      <input
        bind:this={searchInput}
        bind:value={search}
        type="text"
        placeholder="Filter title, agent, project, branch… (Ctrl+K)"
        class="w-full rounded-md border border-zinc-800 bg-zinc-900/90 px-2.5 py-1.5 pr-7 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
      />
      {#if search}
        <button
          class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded px-1 text-xs text-zinc-400 hover:text-zinc-200"
          onclick={() => (search = '')}
          title="Clear search"
        >
          ×
        </button>
      {/if}
    </div>

    <!-- Scope Filter Strip: Host · Agent · Project -->
    <div class="grid grid-cols-3 gap-1 text-[11px]">
      <select
        value={hostFilter ?? ''}
        onchange={(e) => {
          const val = (e.currentTarget as HTMLSelectElement).value || null;
          onHostFilterChange(val);
          if (val && agentFilter && !agents.some((a) => a.id === agentFilter && a.hostId === val)) {
            agentFilter = null;
          }
        }}
        class="min-w-0 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 focus:border-indigo-500 focus:outline-none"
        title="Filter by host"
      >
        <option value="">All hosts</option>
        {#each hosts as h}
          <option value={h.id}>{h.name}</option>
        {/each}
      </select>

      <select
        value={agentFilter ?? ''}
        onchange={(e) => (agentFilter = (e.currentTarget as HTMLSelectElement).value || null)}
        class="min-w-0 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 focus:border-indigo-500 focus:outline-none"
        title="Filter by agent"
      >
        <option value="">All agents</option>
        {#each visibleAgents as a}
          <option value={a.id}>{a.name}</option>
        {/each}
      </select>

      <select
        value={projectFilter ?? ''}
        onchange={(e) => (projectFilter = (e.currentTarget as HTMLSelectElement).value || null)}
        class="min-w-0 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 focus:border-indigo-500 focus:outline-none"
        title="Filter by project"
      >
        <option value="">All projects</option>
        {#each uniqueProjects as p}
          <option value={p}>{p}</option>
        {/each}
      </select>
    </div>

    <!-- Quick Flag Toggles -->
    <div class="flex flex-wrap items-center justify-between gap-1 text-[10px]">
      <div class="flex items-center gap-1">
        <button
          class="rounded px-1.5 py-0.5 transition {pinnedOnly
            ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
            : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'}"
          onclick={() => (pinnedOnly = !pinnedOnly)}
        >
          Pinned
        </button>
        <button
          class="rounded px-1.5 py-0.5 transition {showArchived
            ? 'bg-zinc-700 text-zinc-100'
            : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'}"
          onclick={() => (showArchived = !showArchived)}
        >
          Archived
        </button>
        <button
          class="rounded px-1.5 py-0.5 transition {!hideAutomated
            ? 'bg-zinc-700 text-zinc-100'
            : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'}"
          onclick={() => (hideAutomated = !hideAutomated)}
          title="Toggle cron, oneshot, webhook, and bot-chat sessions"
        >
          {hideAutomated ? 'Bots hidden' : 'Showing bots'}
        </button>
      </div>

      {#if hasActiveFilters}
        <button
          class="text-[10px] text-indigo-400 hover:text-indigo-300"
          onclick={clearFilters}
        >
          Reset
        </button>
      {/if}
    </div>

    <!-- Quick Presets for Two Dials -->
    <div class="flex flex-wrap items-center gap-1 pt-0.5 text-[10px]">
      <button
        type="button"
        class="rounded px-1.5 py-0.5 transition {groupBy === 'project' && orderBy === 'updated'
          ? 'bg-indigo-500/20 text-indigo-300'
          : 'bg-zinc-900 text-zinc-500 hover:text-zinc-200'}"
        onclick={() =>
          onDialsChange({ groupBy: 'project', orderBy: 'updated', orderDirection: 'desc', density })}
      >
        By Project
      </button>
      <button
        type="button"
        class="rounded px-1.5 py-0.5 transition {groupBy === 'agent' && orderBy === 'updated'
          ? 'bg-indigo-500/20 text-indigo-300'
          : 'bg-zinc-900 text-zinc-500 hover:text-zinc-200'}"
        onclick={() =>
          onDialsChange({ groupBy: 'agent', orderBy: 'updated', orderDirection: 'desc', density })}
      >
        By Agent
      </button>
      <button
        type="button"
        class="rounded px-1.5 py-0.5 transition {groupBy === 'updated' && orderBy === 'updated'
          ? 'bg-indigo-500/20 text-indigo-300'
          : 'bg-zinc-900 text-zinc-500 hover:text-zinc-200'}"
        onclick={() =>
          onDialsChange({ groupBy: 'updated', orderBy: 'updated', orderDirection: 'desc', density })}
      >
        Recent
      </button>
      <button
        type="button"
        class="rounded px-1.5 py-0.5 transition {groupBy === 'status' && orderBy === 'status'
          ? 'bg-indigo-500/20 text-indigo-300'
          : 'bg-zinc-900 text-zinc-500 hover:text-zinc-200'}"
        onclick={() =>
          onDialsChange({ groupBy: 'status', orderBy: 'status', orderDirection: 'desc', density })}
      >
        Attention
      </button>
    </div>

    <!-- Two Dials: Group By + Order By -->
    <div class="grid grid-cols-2 gap-1.5 pt-0.5 text-xs">
      <label class="flex flex-col gap-0.5">
        <span class="text-[10px] uppercase tracking-wider text-zinc-500">Group by</span>
        <select
          value={groupBy}
          onchange={(e) => updateGroupBy((e.currentTarget as HTMLSelectElement).value as GroupByDial)}
          class="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none"
        >
          <option value="project">Project</option>
          <option value="agent">Agent</option>
          <option value="updated">Last Updated</option>
          <option value="status">Status</option>
          <option value="none">None (Flat)</option>
        </select>
      </label>

      <label class="flex flex-col gap-0.5">
        <span class="text-[10px] uppercase tracking-wider text-zinc-500">Order by</span>
        <div class="flex gap-1">
          <select
            value={orderBy}
            onchange={(e) => updateOrderBy((e.currentTarget as HTMLSelectElement).value as OrderByDial)}
            class="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none"
          >
            <option value="updated">Updated</option>
            <option value="created">Created</option>
            <option value="status">Status</option>
            <option value="agent">Agent</option>
            <option value="project">Project</option>
            <option value="title">Title</option>
          </select>
          <button
            class="rounded border border-zinc-800 bg-zinc-900 px-1.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
            onclick={toggleDirection}
            title={orderDirection === 'desc' ? 'Descending (click for ascending)' : 'Ascending (click for descending)'}
          >
            {orderDirection === 'desc' ? '↓' : '↑'}
          </button>
        </div>
      </label>
    </div>
  </div>

  <!-- Non-blocking Host/Agent Fetch Warnings -->
  {#if errors.length > 0}
    <div class="border-b border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200/90">
      <div class="flex items-center justify-between gap-2">
        <span class="truncate">
          {errors.length} agent{errors.length === 1 ? '' : 's'} unreachable ({errors.map((e) => e.agentName).join(', ')})
        </span>
        <button class="shrink-0 underline hover:text-amber-100" onclick={onRefresh}>
          Retry
        </button>
      </div>
    </div>
  {/if}

  <!-- Session List -->
  <div class="flex-1 overflow-y-auto px-2 py-2">
    {#if loading && sessions.length === 0}
      <div class="space-y-2 p-1">
        {#each [1, 2, 3, 4, 5] as _}
          <div class="h-14 animate-pulse rounded-lg bg-zinc-900/80"></div>
        {/each}
      </div>
    {:else if filtered.length === 0}
      <div class="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-4 text-center text-xs text-zinc-400">
        <p class="font-medium text-zinc-300">No matching sessions</p>
        <p class="mt-1 text-[11px] text-zinc-500">
          {sessions.length > 0
            ? 'Try relaxing your scope filters or search query.'
            : 'Start a new session or verify your host gateways are online.'}
        </p>
        {#if hasActiveFilters}
          <button
            class="mt-2.5 rounded bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
            onclick={clearFilters}
          >
            Clear filters
          </button>
        {/if}
      </div>
    {:else}
      <div class="space-y-3">
        {#each groups as group (group.key)}
          <div>
            {#if groupBy !== 'none'}
              <button
                class="mb-1 flex w-full items-center justify-between rounded px-1.5 py-0.5 text-left text-[10px] font-semibold uppercase tracking-wider text-zinc-400 hover:bg-zinc-900/70 hover:text-zinc-200"
                onclick={() => toggleGroup(group.key)}
              >
                <span class="flex items-center gap-1.5 truncate">
                  <span class="text-[9px] text-zinc-500">
                    {collapsedGroups[group.key] ? '▸' : '▾'}
                  </span>
                  <span class="truncate">{group.label}</span>
                </span>
                <span class="font-mono text-[10px] text-zinc-500">{group.sessions.length}</span>
              </button>
            {/if}

            {#if !collapsedGroups[group.key]}
              <div class="space-y-1">
                {#each group.sessions as s (sessionKey(s))}
                  {@const key = sessionKey(s)}
                  {@const isSelected = selectedSessionKey === key}
                  {@const modelBadge = formatModelBadge(s.model)}
                  <!-- svelte-ignore a11y_click_events_have_key_events -->
                  <!-- svelte-ignore a11y_no_static_element_interactions -->
                  <div
                    class="group relative cursor-pointer rounded-lg border transition {density === 'compact'
                      ? 'px-2 py-1.5'
                      : 'px-2.5 py-2'} {isSelected
                      ? 'border-indigo-500/60 bg-indigo-950/35'
                      : 'border-transparent bg-zinc-900/35 hover:border-zinc-800 hover:bg-zinc-900/80'} {busyKey === key
                      ? 'opacity-60'
                      : ''}"
                    onclick={() => onSelectSession(s)}
                    oncontextmenu={(e) => openContextMenu(e, s)}
                  >
                    <!-- Row 1: Status + Pin + Title + Time -->
                    <div class="flex items-center gap-1.5">
                      <span
                        class="h-1.5 w-1.5 shrink-0 rounded-full {statusDotClass(s.status)}"
                        title={s.status}
                      ></span>

                      {#if s.pinned}
                        <span class="shrink-0 text-[10px] text-amber-400" title="Pinned">★</span>
                      {/if}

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
                          class="min-w-0 flex-1 truncate text-xs font-medium {isSelected
                            ? 'text-zinc-50'
                            : 'text-zinc-200'}"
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
                          class="rounded px-1 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-amber-300"
                          title={s.pinned ? 'Unpin' : 'Pin'}
                          onclick={() => runAction(s, () => onPinToggle(s))}
                        >
                          {s.pinned ? '★' : '☆'}
                        </button>
                        <button
                          class="rounded px-1 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                          title="Rename"
                          onclick={() => beginRename(s)}
                        >
                          ✎
                        </button>
                        <button
                          class="rounded px-1 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                          title="More actions"
                          onclick={(e) => openContextMenu(e, s)}
                        >
                          ⋯
                        </button>
                      </div>
                    </div>

                    <!-- Optional 1-line preview in comfortable density -->
                    {#if density === 'comfortable' && s.preview && s.preview !== s.title}
                      <p class="mt-0.5 truncate pl-3 text-[11px] text-zinc-400">
                        {s.preview}
                      </p>
                    {/if}

                    <!-- Metadata Pills: Agent · Project/Branch · Model -->
                    <div class="mt-1.5 flex flex-wrap items-center gap-1 pl-3 text-[10px]">
                      <span
                        class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium"
                        style="background-color: {s.agentColor}22; color: {s.agentColor};"
                      >
                        <span
                          class="h-1.5 w-1.5 rounded-full"
                          style="background-color: {s.agentColor};"
                        ></span>
                        {s.agentName}
                      </span>

                      {#if groupBy !== 'project' && s.projectName}
                        <span class="max-w-[110px] truncate rounded bg-zinc-800/80 px-1.5 py-0.5 text-zinc-300">
                          {s.projectName}
                        </span>
                      {/if}

                      {#if s.gitBranch}
                        <span class="max-w-[85px] truncate rounded bg-zinc-800/60 px-1.5 py-0.5 font-mono text-zinc-400">
                          {s.gitBranch}
                        </span>
                      {/if}

                      {#if modelBadge}
                        <span class="max-w-[120px] truncate rounded border border-zinc-800 bg-zinc-950/70 px-1.5 py-0.5 font-mono text-[9.5px] text-zinc-400">
                          {modelBadge}
                        </span>
                      {/if}
                    </div>
                  </div>
                {/each}
              </div>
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
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => runAction(s, () => onPinToggle(s))}
    >
      <span>{s.pinned ? 'Unpin' : 'Pin'}</span>
      <span class="text-zinc-500">★</span>
    </button>
    <button
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => beginRename(s)}
    >
      <span>Rename</span>
      <span class="text-zinc-500">✎</span>
    </button>
    <button
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => runAction(s, () => onFork(s))}
    >
      <span>Fork session</span>
      <span class="text-zinc-500">⑂</span>
    </button>
    <button
      class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
      onclick={() => runAction(s, () => onArchiveToggle(s))}
    >
      <span>{s.archived ? 'Unarchive' : 'Archive'}</span>
      <span class="text-zinc-500">▤</span>
    </button>
    <div class="my-1 border-t border-zinc-800"></div>
    <button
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
