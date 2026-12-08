<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import {
    applyProjectOrder,
    filterSessions,
    formatModelBadge,
    formatRelativeTime,
    getProjectBadgeInfo,
    isReorderableProjectKey,
    organizeSessions,
    reorderProjectKeys,
  } from '../sessions';
  import type {
    AgentConfig,
    AgentFetchError,
    GroupByDial,
    HostConfig,
    OrderByDial,
    OrderDirection,
    ProjectConfig,
    SessionDensity,
    SessionSummary,
  } from '../types';

  interface Props {
    hosts: HostConfig[];
    agents: AgentConfig[];
    projects: ProjectConfig[];
    sessions: SessionSummary[];
    errors: AgentFetchError[];
    loading: boolean;
    selectedSessionKey: string | null;
    hostFilter: string | null;
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
    projectOrder: string[];
    searchInput?: HTMLInputElement | null;
    onSelectSession: (session: SessionSummary) => void;
    onNewSession: (preset?: { agentId?: string; projectPath?: string }) => void;
    onAddProject: (name: string, path: string) => Promise<void>;
    onRefresh: () => void;
    onHostFilterChange: (hostId: string | null) => void;
    onDialsChange: (next: {
      groupBy: GroupByDial;
      orderBy: OrderByDial;
      orderDirection: OrderDirection;
      density: SessionDensity;
    }) => void;
    onProjectOrderChange: (order: string[]) => void;
    onPinToggle: (session: SessionSummary) => Promise<void>;
    onRename: (session: SessionSummary, title: string) => Promise<void>;
    onFork: (session: SessionSummary) => Promise<void>;
    onArchiveToggle: (session: SessionSummary) => Promise<void>;
    onDelete: (session: SessionSummary) => Promise<void>;
  }

  let {
    hosts,
    agents,
    projects,
    sessions,
    errors,
    loading,
    selectedSessionKey,
    hostFilter,
    groupBy,
    orderBy,
    orderDirection,
    density,
    projectOrder,
    searchInput = $bindable(null),
    onSelectSession,
    onNewSession,
    onAddProject,
    onRefresh,
    onHostFilterChange,
    onDialsChange,
    onProjectOrderChange,
    onPinToggle,
    onRename,
    onFork,
    onArchiveToggle,
    onDelete,
  }: Props = $props();

  const GROUP_PREVIEW_LIMIT = 8;

  let agentFilter = $state<string | null>(null);
  let search = $state('');
  let showArchived = $state(false);
  let hideAutomated = $state(true);
  let optionsOpen = $state(false);

  // Add Project inline form
  let addingProject = $state(false);
  let newProjectPath = $state('');
  let newProjectName = $state('');
  let savingProject = $state(false);
  let projectError = $state<string | null>(null);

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

  // Zone 1: Active / Needs Attention (running or waiting for approval) — floats to top
  const activeSessions = $derived(
    filtered.filter((s) => s.status === 'needs_approval' || s.status === 'running'),
  );
  const activeKeys = $derived(new Set(activeSessions.map((s) => sessionKey(s))));

  // Zone 2: Pinned — always visible together at the top, matching Hermes Desktop
  const pinnedSessions = $derived(
    filtered.filter((s) => s.pinned && !activeKeys.has(sessionKey(s))),
  );
  const pinnedKeys = $derived(new Set(pinnedSessions.map((s) => sessionKey(s))));

  // Zone 3: Workspace groups (everything not already surfaced in Active or Pinned)
  const remainingSessions = $derived(
    filtered.filter((s) => !activeKeys.has(sessionKey(s)) && !pinnedKeys.has(sessionKey(s))),
  );

  // Project groups can be reordered only on the full, unfiltered project view: a search
  // or agent filter shows a partial list, so a drag there would save a misleading order.
  const reorderEnabled = $derived(groupBy === 'project' && !search.trim() && !agentFilter);

  const groups = $derived(
    groupBy === 'project' ? applyProjectOrder(automaticGroups(), projectOrder) : automaticGroups(),
  );

  // Keys of the project groups that can be moved, in displayed order (excludes Unassigned).
  const reorderableKeys = $derived(
    reorderEnabled ? groups.map((g) => g.key).filter(isReorderableProjectKey) : [],
  );

  function automaticGroups() {
    const base = organizeSessions(remainingSessions, {
      groupBy,
      orderBy,
      direction: orderDirection,
    });

    // When grouped by Project and not searching, ensure every configured Project folder
    // appears in the PROJECTS tree even if it has 0 sessions yet (exact Hermes parity).
    if (groupBy === 'project' && !search.trim() && !agentFilter) {
      const existingKeys = new Set(base.map((g) => g.key));
      const extras = projects
        .filter((p) => !existingKeys.has(p.name.trim().toLowerCase()))
        .map((p) => ({
          key: p.name.trim().toLowerCase(),
          label: p.name,
          sessions: [] as SessionSummary[],
        }));
      if (extras.length > 0) {
        // Insert empty configured projects right before "Unassigned"
        const unassignedIdx = base.findIndex((g) => g.key === 'unassigned');
        if (unassignedIdx >= 0) {
          return [...base.slice(0, unassignedIdx), ...extras, ...base.slice(unassignedIdx)];
        }
        return [...base, ...extras];
      }
    }
    return base;
  }

  // ---- Drag-to-reorder project groups (pointer events; no HTML5 drag and drop) ----

  const DRAG_THRESHOLD_PX = 5;
  const AUTOSCROLL_EDGE_PX = 44;
  const AUTOSCROLL_MAX_STEP_PX = 16;

  let scrollEl: HTMLDivElement | null = null;
  // `slot` is the insertion position among reorderableKeys (0 = before the first group,
  // reorderableKeys.length = after the last one).
  let drag = $state<{ key: string; slot: number } | null>(null);
  let reorderAnnouncement = $state('');
  let endActiveDrag: (() => void) | null = null;

  function commitMove(key: string, label: string, toIndex: number): boolean {
    const keys = reorderableKeys;
    const from = keys.indexOf(key);
    if (from < 0 || toIndex < 0 || toIndex >= keys.length || toIndex === from) return false;
    onProjectOrderChange(reorderProjectKeys(projectOrder, keys, key, toIndex));
    reorderAnnouncement = `${label} moved to position ${toIndex + 1} of ${keys.length}.`;
    return true;
  }

  function resetProjectOrder() {
    onProjectOrderChange([]);
    reorderAnnouncement = 'Project order reset to automatic.';
  }

  // Swallow the click that follows a drag so the header does not expand or collapse.
  function swallowClickUntilRelease(alreadyReleased: boolean) {
    const swallow = (ev: MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    window.addEventListener('click', swallow, true);
    const stop = () => {
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      // The click (if any) is dispatched right after pointerup, before this timer runs.
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    };
    if (alreadyReleased) {
      stop();
    } else {
      window.addEventListener('pointerup', stop, true);
      window.addEventListener('pointercancel', stop, true);
    }
  }

  function handleHeaderPointerDown(e: PointerEvent, key: string, label: string) {
    if (!reorderEnabled || e.button !== 0 || !isReorderableProjectKey(key)) return;
    if ((e.target as HTMLElement).closest('[data-no-drag]')) return;

    endActiveDrag?.();

    const headerEl = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    let pointerY = startY;
    let active = false;
    let frame = 0;

    const updateSlot = () => {
      if (!scrollEl || !drag) return;
      let slot = 0;
      for (const el of scrollEl.querySelectorAll<HTMLElement>('[data-reorder-group]')) {
        const rect = el.getBoundingClientRect();
        if (pointerY > rect.top + rect.height / 2) slot += 1;
      }
      if (slot !== drag.slot) drag = { key, slot };
    };

    // Runs only while the pointer sits in an edge zone and the list can still scroll.
    const autoScroll = () => {
      frame = 0;
      if (!active || !scrollEl) return;
      const rect = scrollEl.getBoundingClientRect();
      const over = Math.max(
        rect.top + AUTOSCROLL_EDGE_PX - pointerY,
        pointerY - (rect.bottom - AUTOSCROLL_EDGE_PX),
      );
      if (over <= 0) return;
      const step = Math.min(AUTOSCROLL_MAX_STEP_PX, 2 + over / 3);
      const before = scrollEl.scrollTop;
      scrollEl.scrollTop += pointerY < rect.top + AUTOSCROLL_EDGE_PX ? -step : step;
      if (scrollEl.scrollTop === before) return;
      updateSlot();
      frame = requestAnimationFrame(autoScroll);
    };

    const stopListening = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKeydown, true);
      window.removeEventListener('blur', onCancel);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (active) {
        document.body.style.cursor = '';
        if (headerEl.hasPointerCapture(pointerId)) headerEl.releasePointerCapture(pointerId);
      }
      endActiveDrag = null;
    };

    const finish = (commit: boolean, released: boolean) => {
      const finished = drag;
      const wasActive = active;
      stopListening();
      active = false;
      drag = null;
      if (!wasActive) return;
      swallowClickUntilRelease(released);
      if (commit && finished) {
        const from = reorderableKeys.indexOf(key);
        commitMove(key, label, finished.slot > from ? finished.slot - 1 : finished.slot);
      }
    };

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      pointerY = ev.clientY;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
        active = true;
        drag = { key, slot: reorderableKeys.indexOf(key) };
        document.body.style.cursor = 'grabbing';
        // Keep receiving moves and the release even when the pointer leaves the window.
        headerEl.setPointerCapture(pointerId);
      }
      ev.preventDefault();
      updateSlot();
      if (!frame) frame = requestAnimationFrame(autoScroll);
    }
    function onUp(ev: PointerEvent) {
      if (ev.pointerId === pointerId) finish(true, true);
    }
    function onCancel() {
      finish(false, true);
    }
    function onKeydown(ev: KeyboardEvent) {
      if (ev.key !== 'Escape') return;
      if (active) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      finish(false, false);
    }

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('blur', onCancel);
    endActiveDrag = () => finish(false, true);
  }

  async function handleHeaderKeydown(e: KeyboardEvent, key: string, label: string) {
    if (!reorderEnabled || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (!isReorderableProjectKey(key)) return;
    e.preventDefault();
    e.stopPropagation();

    const from = reorderableKeys.indexOf(key);
    const to = from + (e.key === 'ArrowUp' ? -1 : 1);
    if (!commitMove(key, label, to)) {
      reorderAnnouncement = `${label} is already ${e.key === 'ArrowUp' ? 'first' : 'last'}.`;
      return;
    }
    // Moving the group's DOM node can drop focus; put it back on the same header.
    await tick();
    for (const el of scrollEl?.querySelectorAll<HTMLElement>('[data-reorder-toggle]') ?? []) {
      if (el.dataset.reorderToggle === key) {
        el.focus();
        el.scrollIntoView({ block: 'nearest' });
        break;
      }
    }
  }

  onDestroy(() => endActiveDrag?.());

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
    optionsOpen = false;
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

  function projectPathForGroup(groupLabel: string, sample: SessionSummary | undefined): string | undefined {
    const configured = projects.find(
      (p) => p.name.trim().toLowerCase() === groupLabel.trim().toLowerCase(),
    );
    if (configured?.path) return configured.path;
    if (sample?.cwd) return sample.cwd;
    if (sample) {
      const agentDefault = agents.find((a) => a.id === sample.agentId)?.defaultProject?.trim();
      if (agentDefault) return agentDefault;
    }
    return undefined;
  }

  function quickNewForGroup(groupLabel: string, sample: SessionSummary | undefined) {
    if (groupBy === 'agent' && sample) {
      onNewSession({ agentId: sample.agentId });
    } else if (groupBy === 'project') {
      const path = projectPathForGroup(groupLabel, sample);
      onNewSession({ projectPath: path, agentId: agentFilter ?? undefined });
    } else {
      onNewSession({ agentId: agentFilter ?? undefined });
    }
  }

  async function submitAddProject(e: SubmitEvent) {
    e.preventDefault();
    const p = newProjectPath.trim();
    if (!p) {
      projectError = 'Enter a folder path (e.g., C:\\dev\\MyProject).';
      return;
    }
    savingProject = true;
    projectError = null;
    try {
      await onAddProject(newProjectName.trim(), p);
      newProjectPath = '';
      newProjectName = '';
      addingProject = false;
    } catch (err) {
      projectError = err instanceof Error ? err.message : String(err);
    } finally {
      savingProject = false;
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
    optionsOpen = false;
  }}
/>

{#snippet sessionRow(s: SessionSummary, omitGroupMeta: boolean)}
  {@const key = sessionKey(s)}
  {@const isSelected = selectedSessionKey === key}
  {@const modelBadge = formatModelBadge(s.model)}
  {@const projectBadge = getProjectBadgeInfo(s)}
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

      {#if density === 'compact' && projectBadge.inferred}
        <span
          class="shrink-0 rounded border border-dashed border-zinc-700/80 px-1 text-[9px] italic text-zinc-500 group-hover:hidden"
          title={projectBadge.tooltip}
        >
          inferred
        </span>
      {/if}

      <span class="shrink-0 font-mono text-[10px] text-zinc-500 group-hover:hidden">
        {formatRelativeTime(s.updatedAt)}
      </span>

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

    {#if density === 'comfortable'}
      <div class="mt-0.5 flex items-center gap-1.5 truncate pl-3 text-[10.5px] text-zinc-500">
        {#if !(omitGroupMeta && groupBy === 'agent')}
          <span class="inline-flex shrink-0 items-center gap-1" style="color: {s.agentColor};">
            <span class="h-1.5 w-1.5 rounded-full" style="background-color: {s.agentColor};"></span>
            {s.agentName}
          </span>
        {/if}

        {#if !(omitGroupMeta && groupBy === 'project') && s.projectName}
          <span
            class="truncate {projectBadge.inferred ? 'text-zinc-500' : 'text-zinc-400'}"
            title={projectBadge.tooltip}
          >
            {projectBadge.name}
          </span>
        {/if}

        {#if projectBadge.inferred}
          <span
            class="shrink-0 rounded border border-dashed border-zinc-700/80 px-1 text-[9px] italic text-zinc-500"
            title={projectBadge.tooltip}
          >
            inferred
          </span>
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

<aside class="flex w-[320px] shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950">
  <div class="sr-only" aria-live="polite">{reorderAnnouncement}</div>
  <!-- Clean Hermes-style Header -->
  <div class="relative space-y-2 border-b border-zinc-800/80 p-2.5">
    <!-- Row 1: Search + New Session -->
    <div class="flex items-center gap-1.5">
      <div class="relative min-w-0 flex-1">
        <input
          bind:this={searchInput}
          bind:value={search}
          type="text"
          placeholder="Search sessions… (Ctrl+K)"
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

      <button
        type="button"
        class="shrink-0 rounded-md bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
        onclick={() => onNewSession({ agentId: agentFilter ?? undefined })}
        title="New session (Ctrl+N)"
      >
        + New
      </button>
    </div>

    <!-- Row 2: 1-Click Agent Bar (all agents) -->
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

    <!-- Row 3: Direct, Unmistakable Group + Sort Bar -->
    <div class="flex items-center gap-1 text-[11px]">
      <select
        value={groupBy}
        onchange={(e) =>
          updateView({ groupBy: (e.currentTarget as HTMLSelectElement).value as GroupByDial })}
        class="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none"
        title="Group sessions by"
      >
        <option value="project">Group: Project</option>
        <option value="agent">Group: Agent</option>
        <option value="updated">Group: Date</option>
        <option value="status">Group: Status</option>
        <option value="none">Group: Flat</option>
      </select>

      <select
        value={orderBy}
        onchange={(e) =>
          updateView({ orderBy: (e.currentTarget as HTMLSelectElement).value as OrderByDial })}
        class="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-200 focus:border-indigo-500 focus:outline-none"
        title="Sort sessions by"
      >
        <option value="updated">Sort: Updated</option>
        <option value="created">Sort: Created</option>
        <option value="status">Sort: Status</option>
        <option value="agent">Sort: Agent</option>
        <option value="project">Sort: Project</option>
        <option value="title">Sort: Title</option>
      </select>

      <button
        type="button"
        class="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
        onclick={() => updateView({ orderDirection: orderDirection === 'desc' ? 'asc' : 'desc' })}
        title={orderDirection === 'desc' ? 'Descending (newest first)' : 'Ascending (oldest / A–Z)'}
      >
        {orderDirection === 'desc' ? '↓' : '↑'}
      </button>

      <button
        type="button"
        class="rounded border px-1.5 py-1 text-[11px] transition {optionsOpen
          ? 'border-indigo-500/70 bg-indigo-950/50 text-indigo-200'
          : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'}"
        onclick={(e) => {
          e.stopPropagation();
          optionsOpen = !optionsOpen;
        }}
        title="Display options (Archived, Bots, Compact, Refresh)"
      >
        ⚙
      </button>
    </div>

    {#if projectOrder.length > 0}
      <button
        type="button"
        class="text-[10px] text-zinc-500 underline-offset-2 hover:text-zinc-200 hover:underline"
        onclick={resetProjectOrder}
      >
        Reset project order
      </button>
    {/if}

    <!-- Compact Display Options Popover -->
    {#if optionsOpen}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="absolute right-2.5 top-[106px] z-40 w-56 space-y-2 rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-xs shadow-2xl"
        onclick={(e) => e.stopPropagation()}
      >
        <label class="flex cursor-pointer items-center justify-between text-[11px] text-zinc-300">
          <span>Compact 1-line rows</span>
          <input
            type="checkbox"
            checked={density === 'compact'}
            onchange={(e) =>
              updateView({
                density: (e.currentTarget as HTMLInputElement).checked ? 'compact' : 'comfortable',
              })}
            class="accent-indigo-500"
          />
        </label>
        <label class="flex cursor-pointer items-center justify-between text-[11px] text-zinc-300">
          <span>Show archived</span>
          <input type="checkbox" bind:checked={showArchived} class="accent-indigo-500" />
        </label>
        <label class="flex cursor-pointer items-center justify-between text-[11px] text-zinc-300">
          <span>Show bot / cron sessions</span>
          <input
            type="checkbox"
            checked={!hideAutomated}
            onchange={(e) => (hideAutomated = !(e.currentTarget as HTMLInputElement).checked)}
            class="accent-indigo-500"
          />
        </label>
        <div class="border-t border-zinc-800/80 pt-2">
          <button
            type="button"
            class="w-full rounded bg-zinc-900 px-2 py-1 text-left text-[11px] text-zinc-300 hover:bg-zinc-800"
            onclick={() => {
              onRefresh();
              optionsOpen = false;
            }}
          >
            ↻ Refresh all hosts
          </button>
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

  <!-- Hermes-Style Scrollable Tree -->
  <div class="flex-1 overflow-y-auto px-2 py-2" bind:this={scrollEl}>
    {#if loading && sessions.length === 0}
      <div class="space-y-1.5 p-1">
        {#each [1, 2, 3, 4, 5, 6] as _}
          <div class="h-10 animate-pulse rounded-md bg-zinc-900/70"></div>
        {/each}
      </div>
    {:else}
      <div class="space-y-3.5">
        <!-- ZONE 1: ACTIVE / NEEDS ATTENTION -->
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

        <!-- ZONE 2: PINNED -->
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

        <!-- ZONE 3: PROJECTS / AGENTS / DATES / FLAT -->
        <div>
          {#if groupBy === 'project'}
            <div class="mb-1.5 flex items-center justify-between px-1.5">
              <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                Projects
              </span>
              <button
                type="button"
                class="rounded px-1.5 py-0.5 text-[10.5px] text-indigo-400 hover:bg-zinc-900 hover:text-indigo-300"
                onclick={() => {
                  addingProject = !addingProject;
                  projectError = null;
                }}
              >
                {addingProject ? 'Cancel' : '+ Add project'}
              </button>
            </div>

            {#if addingProject}
              <form
                class="mb-2.5 space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 p-2 text-xs"
                onsubmit={submitAddProject}
              >
                <!-- svelte-ignore a11y_autofocus -->
                <input
                  autofocus
                  bind:value={newProjectPath}
                  type="text"
                  placeholder="Folder path (e.g. C:\dev\MyProject)"
                  class="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                />
                <input
                  bind:value={newProjectName}
                  type="text"
                  placeholder="Display name (optional)"
                  class="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
                />
                {#if projectError}
                  <p class="text-[10.5px] text-red-400">{projectError}</p>
                {/if}
                <div class="flex justify-end gap-1.5 pt-0.5">
                  <button
                    type="submit"
                    disabled={savingProject}
                    class="rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {savingProject ? 'Adding…' : 'Add Project'}
                  </button>
                </div>
              </form>
            {/if}
          {/if}

          {#if groups.length === 0 && filtered.length === 0}
            <div class="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-4 text-center text-xs text-zinc-400">
              <p class="font-medium text-zinc-300">No matching sessions</p>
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
            <div class="space-y-2.5">
              {#each groups as group (group.key)}
                {@const visible = visibleSlice(group.key, group.sessions)}
                {@const hiddenCount = group.sessions.length - visible.length}
                {@const movable = reorderEnabled && isReorderableProjectKey(group.key)}
                {@const moveIndex = movable ? reorderableKeys.indexOf(group.key) : -1}
                <div class="relative {drag?.key === group.key ? 'opacity-60' : ''}">
                  {#if drag && movable && drag.slot === moveIndex}
                    <div
                      class="pointer-events-none absolute inset-x-1 -top-1.5 z-10 h-0.5 rounded-full bg-indigo-400"
                      aria-hidden="true"
                    ></div>
                  {/if}
                  {#if groupBy !== 'none'}
                    <div
                      class="group/hdr mb-0.5 flex items-center justify-between rounded px-1.5 py-0.5 hover:bg-zinc-900/70 {movable
                        ? 'cursor-grab'
                        : ''}"
                      data-reorder-group={movable ? group.key : undefined}
                    >
                      <button
                        type="button"
                        data-reorder-toggle={group.key}
                        class="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-semibold text-zinc-300 hover:text-white"
                        onclick={() => toggleGroup(group.key)}
                        onpointerdown={(e) => handleHeaderPointerDown(e, group.key, group.label)}
                        onkeydown={(e) => handleHeaderKeydown(e, group.key, group.label)}
                        aria-keyshortcuts={movable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                        aria-label={movable
                          ? `${group.label}, ${collapsedGroups[group.key] ? 'collapsed' : 'expanded'}, ${group.sessions.length} sessions. Alt plus arrow up or arrow down moves this project group.`
                          : undefined}
                      >
                        {#if movable}
                          <span
                            class="w-3 shrink-0 select-none text-center text-[10px] leading-none tracking-tighter text-zinc-500 opacity-0 group-hover/hdr:opacity-100 group-focus-within/hdr:opacity-100"
                            aria-hidden="true"
                          >⋮⋮</span>
                        {/if}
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
                        data-no-drag
                        class="hidden rounded px-1.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 group-hover/hdr:block"
                        title="New session in {group.label}"
                        onclick={() => quickNewForGroup(group.label, group.sessions[0])}
                      >
                        +
                      </button>
                    </div>
                  {/if}

                  {#if !collapsedGroups[group.key]}
                    {#if visible.length === 0}
                      <div class="pl-5 py-1 text-[11px] text-zinc-600">
                        No sessions yet — hover header and click +
                      </div>
                    {:else}
                      <div class="space-y-0.5">
                        {#each visible as s (sessionKey(s))}
                          {@render sessionRow(s, true)}
                        {/each}
                      </div>
                    {/if}

                    {#if hiddenCount > 0}
                      <button
                        type="button"
                        class="mt-0.5 w-full rounded px-2 py-1 text-left text-[11px] text-zinc-500 hover:bg-zinc-900/60 hover:text-zinc-300"
                        onclick={() => expandGroupAll(group.key)}
                      >
                        Show {hiddenCount} older…
                      </button>
                    {:else if expandedGroups[group.key] && group.sessions.length > GROUP_PREVIEW_LIMIT && !search.trim()}
                      <button
                        type="button"
                        class="mt-0.5 w-full rounded px-2 py-1 text-left text-[11px] text-zinc-500 hover:bg-zinc-900/60 hover:text-zinc-300"
                        onclick={() => expandGroupAll(group.key)}
                      >
                        Show less
                      </button>
                    {/if}
                  {/if}
                  {#if drag && movable && drag.slot === reorderableKeys.length && moveIndex === reorderableKeys.length - 1}
                    <div
                      class="pointer-events-none absolute inset-x-1 -bottom-1.5 z-10 h-0.5 rounded-full bg-indigo-400"
                      aria-hidden="true"
                    ></div>
                  {/if}
                </div>
              {/each}
            </div>
          {/if}
        </div>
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
