<script lang="ts">
  import { onMount } from 'svelte';
  import NewSessionModal from './lib/components/NewSessionModal.svelte';
  import SessionPreviewPane from './lib/components/SessionPreviewPane.svelte';
  import SessionSidebar from './lib/components/SessionSidebar.svelte';
  import {
    createSession,
    deleteSession,
    forkSession,
    getAppBootstrap,
    getHostsHealth,
    listAllSessions,
    patchSession,
    saveUiPreferences,
  } from './lib/ipc';
  import type {
    AgentFetchError,
    AppBootstrap,
    CreateSessionRequest,
    GroupByDial,
    HostHealthStatus,
    OrderByDial,
    OrderDirection,
    SessionDensity,
    SessionSummary,
  } from './lib/types';

  let bootstrap = $state<AppBootstrap | null>(null);
  let error = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let activeView = $state<'sessions' | 'crons'>('sessions');

  let hostHealth = $state<HostHealthStatus[]>([]);
  let sessions = $state<SessionSummary[]>([]);
  let fetchErrors = $state<AgentFetchError[]>([]);
  let loadingSessions = $state(false);

  let selectedSessionKey = $state<string | null>(null);
  let hostFilter = $state<string | null>(null);
  let showNewModal = $state(false);
  let searchInput = $state<HTMLInputElement | null>(null);

  let groupBy = $state<GroupByDial>('project');
  let orderBy = $state<OrderByDial>('updated');
  let orderDirection = $state<OrderDirection>('desc');
  let density = $state<SessionDensity>('comfortable');

  function sessionKey(s: SessionSummary): string {
    return `${s.agentId}:${s.id}`;
  }

  const selectedSession = $derived(
    sessions.find((s) => sessionKey(s) === selectedSessionKey) ?? null,
  );

  function hostNameFor(hostId: string): string {
    return bootstrap?.config.hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  async function refreshAll() {
    loadingSessions = true;
    actionError = null;
    try {
      const [health, sessRes] = await Promise.all([
        getHostsHealth(),
        listAllSessions({ limit: 50 }),
      ]);
      hostHealth = health;
      sessions = sessRes.sessions;
      fetchErrors = sessRes.errors;
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    } finally {
      loadingSessions = false;
    }
  }

  onMount(async () => {
    try {
      const data = await getAppBootstrap();
      bootstrap = data;
      groupBy = data.config.ui.groupBy;
      orderBy = data.config.ui.orderBy;
      orderDirection = data.config.ui.orderDirection;
      density = data.config.ui.density;
      await refreshAll();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  });

  function handleKeydown(e: KeyboardEvent) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      activeView = 'sessions';
      searchInput?.focus();
      searchInput?.select();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      showNewModal = true;
    } else if (e.key === 'Escape' && showNewModal) {
      showNewModal = false;
    }
  }

  async function handleDialsChange(next: {
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
  }) {
    groupBy = next.groupBy;
    orderBy = next.orderBy;
    orderDirection = next.orderDirection;
    density = next.density;
    try {
      await saveUiPreferences(next);
    } catch {
      // Non-fatal UI pref write error
    }
  }

  function replaceSession(updated: SessionSummary) {
    const key = sessionKey(updated);
    const idx = sessions.findIndex((s) => sessionKey(s) === key);
    if (idx >= 0) {
      sessions = [...sessions.slice(0, idx), updated, ...sessions.slice(idx + 1)];
    } else {
      sessions = [updated, ...sessions];
    }
  }

  async function handlePinToggle(s: SessionSummary) {
    actionError = null;
    try {
      const updated = await patchSession(s.agentId, s.id, { pinned: !s.pinned });
      replaceSession(updated);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleRename(s: SessionSummary, title: string) {
    actionError = null;
    try {
      const updated = await patchSession(s.agentId, s.id, { title });
      replaceSession(updated);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleFork(s: SessionSummary) {
    actionError = null;
    try {
      const forked = await forkSession(s.agentId, s.id);
      sessions = [forked, ...sessions];
      selectedSessionKey = sessionKey(forked);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleArchiveToggle(s: SessionSummary) {
    actionError = null;
    try {
      const updated = await patchSession(s.agentId, s.id, { archived: !s.archived });
      replaceSession(updated);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleDelete(s: SessionSummary) {
    actionError = null;
    try {
      await deleteSession(s.agentId, s.id);
      const key = sessionKey(s);
      sessions = sessions.filter((item) => sessionKey(item) !== key);
      if (selectedSessionKey === key) {
        selectedSessionKey = null;
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleCreateSession(agentId: string, req: CreateSessionRequest) {
    const created = await createSession(agentId, req);
    sessions = [created, ...sessions];
    selectedSessionKey = sessionKey(created);
    activeView = 'sessions';
  }

  function hostDotClass(h: HostHealthStatus): string {
    if (!h.online) return 'bg-red-500';
    if (h.status === 'ok') return 'bg-emerald-400';
    return 'bg-amber-400';
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="flex h-screen w-screen flex-col bg-zinc-950 text-zinc-100">
  <!-- Top Header Bar -->
  <header class="flex h-11 shrink-0 items-center justify-between border-b border-zinc-800/80 bg-zinc-950/95 px-3">
    <div class="flex items-center gap-3">
      <div class="flex items-center gap-2">
        <span class="inline-block h-2.5 w-2.5 rounded-full bg-indigo-400"></span>
        <span class="text-sm font-semibold tracking-tight text-zinc-100">Iris</span>
        {#if bootstrap}
          <span class="rounded bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-400">
            v{bootstrap.appVersion}
          </span>
        {/if}
      </div>

      <nav class="ml-2 flex items-center gap-1 rounded-md bg-zinc-900/90 p-0.5 text-xs">
        <button
          class="rounded px-2.5 py-1 transition {activeView === 'sessions'
            ? 'bg-zinc-800 text-zinc-100'
            : 'text-zinc-400 hover:text-zinc-200'}"
          onclick={() => (activeView = 'sessions')}
        >
          Sessions
        </button>
        <button
          class="rounded px-2.5 py-1 transition {activeView === 'crons'
            ? 'bg-zinc-800 text-zinc-100'
            : 'text-zinc-400 hover:text-zinc-200'}"
          onclick={() => (activeView = 'crons')}
        >
          Crons
        </button>
      </nav>
    </div>

    <!-- Live Host Health Strip -->
    <div class="flex items-center gap-1.5 text-[11px]">
      {#each hostHealth as h (h.hostId)}
        <button
          class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition {hostFilter === h.hostId
            ? 'border-indigo-500/70 bg-indigo-950/60 text-indigo-200'
            : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700'}"
          onclick={() => (hostFilter = hostFilter === h.hostId ? null : h.hostId)}
          title="{h.name} ({h.baseUrl}) — {h.status}{h.version ? ` v${h.version}` : ''}{h.error ? ` · ${h.error}` : ''}"
        >
          <span class="h-1.5 w-1.5 rounded-full {hostDotClass(h)}"></span>
          <span>{h.name}</span>
          {#if h.online}
            <span class="font-mono text-[10px] text-zinc-500">{h.latencyMs}ms</span>
          {:else}
            <span class="text-[10px] text-red-400">offline</span>
          {/if}
        </button>
      {/each}

      {#if hostHealth.length === 0 && bootstrap}
        <span class="rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-0.5 text-zinc-400">
          Hosts: {bootstrap.config.hosts.length}
        </span>
      {/if}

      <span class="ml-1 rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-0.5 text-zinc-500">
        Switcher (M4)
      </span>
    </div>
  </header>

  {#if actionError}
    <div class="flex items-center justify-between border-b border-red-500/30 bg-red-950/40 px-3 py-1.5 text-xs text-red-200">
      <span>{actionError}</span>
      <button class="text-red-300 hover:text-red-100" onclick={() => (actionError = null)}>×</button>
    </div>
  {/if}

  <!-- Main Workspace -->
  <div class="flex min-h-0 flex-1">
    {#if bootstrap}
      <SessionSidebar
        hosts={bootstrap.config.hosts}
        agents={bootstrap.config.agents}
        {sessions}
        errors={fetchErrors}
        loading={loadingSessions}
        {selectedSessionKey}
        {hostFilter}
        {groupBy}
        {orderBy}
        {orderDirection}
        {density}
        bind:searchInput
        onSelectSession={(s) => {
          selectedSessionKey = sessionKey(s);
          activeView = 'sessions';
        }}
        onNewSession={() => (showNewModal = true)}
        onRefresh={refreshAll}
        onHostFilterChange={(id) => (hostFilter = id)}
        onDialsChange={handleDialsChange}
        onPinToggle={handlePinToggle}
        onRename={handleRename}
        onFork={handleFork}
        onArchiveToggle={handleArchiveToggle}
        onDelete={handleDelete}
      />
    {:else}
      <aside class="flex w-[340px] shrink-0 items-center justify-center border-r border-zinc-800/80 bg-zinc-950 p-4 text-xs text-zinc-500">
        {#if error}
          <div class="rounded-md border border-red-500/40 bg-red-950/40 p-3 text-red-200">
            Bootstrap error: {error}
          </div>
        {:else}
          Loading workspace…
        {/if}
      </aside>
    {/if}

    <!-- Main Content Surface -->
    <main class="flex min-h-0 min-w-0 flex-1 flex-col bg-zinc-950">
      {#if activeView === 'crons'}
        <div class="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <h1 class="text-lg font-semibold tracking-tight text-zinc-100">Scheduled Jobs</h1>
          <p class="mt-2 max-w-md text-xs leading-relaxed text-zinc-400">
            Unified cross-host cron manager lands in Milestone M4. The Rust gateway client already fetches jobs across all configured hosts.
          </p>
        </div>
      {:else if selectedSession}
        <SessionPreviewPane
          session={selectedSession}
          hostName={hostNameFor(selectedSession.hostId)}
        />
      {:else}
        <div class="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <div class="max-w-md space-y-3">
            <h1 class="text-xl font-semibold tracking-tight text-zinc-100">Iris Workspace</h1>
            <p class="text-xs leading-relaxed text-zinc-400">
              Select any session on the left to inspect its transcript, or press
              <kbd class="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">Ctrl+N</kbd>
              to start a new session on any host and agent.
            </p>
            {#if bootstrap}
              <p class="break-all rounded-md border border-zinc-800/80 bg-zinc-900/50 px-3 py-2 font-mono text-[11px] text-zinc-400">
                Config: {bootstrap.configPath}
              </p>
            {/if}
          </div>
        </div>
      {/if}
    </main>
  </div>
</div>

{#if bootstrap}
  <NewSessionModal
    open={showNewModal}
    hosts={bootstrap.config.hosts}
    agents={bootstrap.config.agents}
    projects={bootstrap.config.projects}
    defaultAgentId={selectedSession?.agentId ?? bootstrap.config.agents[0]?.id ?? null}
    onClose={() => (showNewModal = false)}
    onCreate={handleCreateSession}
  />
{/if}
