<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppBootstrap } from './lib/ipc';
  import type {
    AppBootstrap,
    GroupByDial,
    OrderByDial,
    OrderDirection,
  } from './lib/types';

  let bootstrap = $state<AppBootstrap | null>(null);
  let error = $state<string | null>(null);
  let activeView = $state<'sessions' | 'crons'>('sessions');
  let groupBy = $state<GroupByDial>('project');
  let orderBy = $state<OrderByDial>('updated');
  let orderDirection = $state<OrderDirection>('desc');

  onMount(async () => {
    try {
      const data = await getAppBootstrap();
      bootstrap = data;
      groupBy = data.config.ui.groupBy;
      orderBy = data.config.ui.orderBy;
      orderDirection = data.config.ui.orderDirection;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  });
</script>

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

    <div class="flex items-center gap-2 text-xs text-zinc-400">
      <span class="rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-1">
        Hosts: {bootstrap ? bootstrap.config.hosts.length : '—'}
      </span>
      <span class="rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-1">
        Account Switcher (M4)
      </span>
    </div>
  </header>

  <!-- Main Workspace -->
  <div class="flex min-h-0 flex-1">
    <!-- Left Two-Dial Session Pane -->
    <aside class="flex w-80 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950">
      <div class="space-y-2 border-b border-zinc-800/80 p-3">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium uppercase tracking-wider text-zinc-400">
            Sessions
          </span>
          <button
            class="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500"
            disabled
            title="Available in M2"
          >
            + New
          </button>
        </div>

        <!-- Two Dials: Group By + Order By -->
        <div class="grid grid-cols-2 gap-1.5 text-xs">
          <label class="flex flex-col gap-1">
            <span class="text-[10px] uppercase tracking-wider text-zinc-500">Group by</span>
            <select
              bind:value={groupBy}
              class="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
            >
              <option value="project">Project</option>
              <option value="agent">Agent</option>
              <option value="updated">Last Updated</option>
              <option value="status">Status</option>
              <option value="none">None (Flat)</option>
            </select>
          </label>

          <label class="flex flex-col gap-1">
            <span class="text-[10px] uppercase tracking-wider text-zinc-500">Order by</span>
            <div class="flex gap-1">
              <select
                bind:value={orderBy}
                class="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
              >
                <option value="updated">Updated</option>
                <option value="created">Created</option>
                <option value="status">Status</option>
                <option value="agent">Agent</option>
                <option value="project">Project</option>
                <option value="title">Title</option>
              </select>
              <button
                class="rounded border border-zinc-800 bg-zinc-900 px-1.5 text-zinc-300 hover:bg-zinc-800"
                onclick={() => (orderDirection = orderDirection === 'desc' ? 'asc' : 'desc')}
                title="Toggle sort direction"
              >
                {orderDirection === 'desc' ? '↓' : '↑'}
              </button>
            </div>
          </label>
        </div>
      </div>

      <div class="flex-1 overflow-y-auto p-3 text-xs text-zinc-400">
        {#if error}
          <div class="rounded-md border border-red-500/40 bg-red-950/40 p-2.5 text-red-200">
            Bootstrap error: {error}
          </div>
        {:else if !bootstrap}
          <p class="text-zinc-500">Loading workspace...</p>
        {:else}
          <div class="space-y-2 rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-3">
            <p class="font-medium text-zinc-200">M0 Shell Ready</p>
            <p class="leading-relaxed text-zinc-400">
              Configured agents: {bootstrap.config.agents.map((a) => a.name).join(', ') || 'None yet'}.
            </p>
            <p class="leading-relaxed text-zinc-500">
              Next milestone (M1) connects the Rust HTTP/SSE gateway client to live :8642 hosts.
            </p>
          </div>
        {/if}
      </div>
    </aside>

    <!-- Main Content Surface -->
    <main class="flex min-w-0 flex-1 flex-col items-center justify-center p-8 text-center">
      <div class="max-w-md space-y-3">
        <h1 class="text-xl font-semibold tracking-tight text-zinc-100">
          {activeView === 'sessions' ? 'Iris Workspace' : 'Scheduled Jobs'}
        </h1>
        <p class="text-sm leading-relaxed text-zinc-400">
          {#if activeView === 'sessions'}
            Native Tauri 2 + Svelte 5 desktop harness over headless Hermes :8642 gateways.
          {:else}
            Unified cross-host cron manager lands in Milestone M4.
          {/if}
        </p>
        {#if bootstrap}
          <p class="break-all rounded-md border border-zinc-800/80 bg-zinc-900/50 px-3 py-2 font-mono text-[11px] text-zinc-400">
            Config: {bootstrap.configPath}
          </p>
        {/if}
      </div>
    </main>
  </div>
</div>
