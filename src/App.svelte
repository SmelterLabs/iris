<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import AccountSwitcherPill from './lib/components/AccountSwitcherPill.svelte';
  import ChatWorkspace from './lib/components/ChatWorkspace.svelte';
  import CronsWorkspace from './lib/components/CronsWorkspace.svelte';
  import DeployBanner from './lib/components/DeployBanner.svelte';
  import NewSessionModal from './lib/components/NewSessionModal.svelte';
  import SessionSidebar from './lib/components/SessionSidebar.svelte';
  import {
    addProject,
    approveRun,
    createSession,
    deleteSession,
    forkSession,
    getAppBootstrap,
    getHostsHealth,
    getModelOptions,
    getRun,
    getSession,
    listAllSessions,
    listSkills,
    listenRunEvents,
    patchSession,
    saveUiPreferences,
    setSessionModel,
    startRun,
    steerRun,
    stopRun,
    subscribeRunEvents,
  } from './lib/ipc';
  import {
    applyPolledRunStatus,
    applyRunStreamPayload,
    buildRunInputPayload,
    createInitialRunState,
    isRunTerminal,
  } from './lib/runs';
  import { parseFavorites, toggleFavorite } from './lib/modelPicker';
  import { isWritableApiSession, resolveProjectPathForSession } from './lib/sessions';
  import type {
    ActiveRunState,
    AgentFetchError,
    AppBootstrap,
    ChatAttachment,
    CreateSessionRequest,
    FavoriteModel,
    GroupByDial,
    HostHealthStatus,
    ModelOptionsResponse,
    OrderByDial,
    OrderDirection,
    RunStreamPayload,
    RunUsage,
    SessionDensity,
    SessionStatus,
    SessionSummary,
    SkillInfo,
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
  let newSessionPreset = $state<{ agentId?: string; projectPath?: string } | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);

  let groupBy = $state<GroupByDial>('project');
  let orderBy = $state<OrderByDial>('updated');
  let orderDirection = $state<OrderDirection>('desc');
  let density = $state<SessionDensity>('comfortable');
  let projectOrder = $state<string[]>([]);
  let favoriteModels = $state<FavoriteModel[]>([]);

  // Durable M3 state keyed by sessionKey (`${agentId}:${sessionId}`) so switching sessions
  // never drops active streams, tool approvals, drafts, or attachments.
  let activeRuns = $state<Record<string, ActiveRunState>>({});
  let historyVersions = $state<Record<string, number>>({});
  let lastUsageBySession = $state<Record<string, RunUsage>>({});
  let draftsBySession = $state<Record<string, string>>({});
  let attachmentsBySession = $state<Record<string, ChatAttachment[]>>({});

  // Per-agent caches for live `/v1/skills` and `/api/model/options`
  let skillsByAgent = $state<Record<string, SkillInfo[]>>({});
  let loadingSkillsByAgent = $state<Record<string, boolean>>({});
  let modelOptionsByAgent = $state<Record<string, ModelOptionsResponse>>({});
  let loadingModelsByAgent = $state<Record<string, boolean>>({});

  let unlistenRunEvents: UnlistenFn | null = null;
  const runIdToSessionKey = new Map<string, string>();
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function sessionKey(s: Pick<SessionSummary, 'agentId' | 'id'>): string {
    return `${s.agentId}:${s.id}`;
  }

  // Overlay live run statuses onto sidebar session summaries so running & needs_approval
  // sessions immediately surface across all hosts.
  const sessionsWithLiveStatus = $derived.by(() =>
    sessions.map((s) => {
      const run = activeRuns[sessionKey(s)];
      if (!run) return s;
      let status: SessionStatus = s.status;
      if (run.status === 'waiting_for_approval') {
        status = 'needs_approval';
      } else if (run.status === 'queued' || run.status === 'running') {
        status = 'running';
      } else if (run.status === 'failed' || run.status === 'interrupted') {
        status = 'error';
      }
      return {
        ...s,
        status,
        model: run.servedModel ?? s.model,
        provider: run.servedProvider ?? s.provider,
      };
    }),
  );

  const selectedSession = $derived(
    sessionsWithLiveStatus.find((s) => sessionKey(s) === selectedSessionKey) ?? null,
  );

  const modalDefaultProjectPath = $derived.by(() => {
    if (newSessionPreset?.projectPath) return newSessionPreset.projectPath;
    if (!selectedSession || !bootstrap) return null;
    if (newSessionPreset?.agentId && newSessionPreset.agentId !== selectedSession.agentId) {
      return null;
    }
    return (
      resolveProjectPathForSession(
        selectedSession,
        bootstrap.config.projects,
        bootstrap.config.agents,
      ) ?? null
    );
  });

  const pendingApprovalsCount = $derived(
    Object.values(activeRuns).filter((r) => r.status === 'waiting_for_approval').length,
  );

  const inFlightRunsCount = $derived(
    Object.values(activeRuns).filter((r) => !isRunTerminal(r.status)).length,
  );

  // Reflect pending approvals in the window title so the taskbar flags background attention
  $effect(() => {
    if (typeof document === 'undefined') return;
    document.title =
      pendingApprovalsCount > 0
        ? `(${pendingApprovalsCount} Approval${pendingApprovalsCount === 1 ? '' : 's'}) Iris`
        : 'Iris';
  });

  function notifyApprovalNeeded(run: ActiveRunState) {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const isBackground = selectedSessionKey !== run.sessionKey || !document.hasFocus();
    if (!isBackground) return;
    const sess = sessions.find((s) => sessionKey(s) === run.sessionKey);
    const title = `Approval needed · ${sess?.agentName ?? run.agentId}`;
    const body =
      run.pendingApproval?.command ??
      run.pendingApproval?.description ??
      'An agent run is waiting for your approval.';

    const fire = () => {
      try {
        const n = new Notification(title, { body, tag: `iris-approval-${run.runId}` });
        n.onclick = () => {
          window.focus();
          selectedSessionKey = run.sessionKey;
          activeView = 'sessions';
        };
      } catch {
        // Notification blocked by OS policy
      }
    };

    if (Notification.permission === 'granted') {
      fire();
    } else if (Notification.permission === 'default') {
      void Notification.requestPermission().then((perm) => {
        if (perm === 'granted') fire();
      });
    }
  }

  function hostNameFor(hostId: string): string {
    return bootstrap?.config.hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  async function ensureAgentMetadata(agentId: string, forceModels = false) {
    if (!skillsByAgent[agentId] && !loadingSkillsByAgent[agentId]) {
      loadingSkillsByAgent = { ...loadingSkillsByAgent, [agentId]: true };
      listSkills(agentId)
        .then((list) => {
          skillsByAgent = { ...skillsByAgent, [agentId]: list };
        })
        .catch(() => {
          // Agent may be offline; retry on next selection
        })
        .finally(() => {
          loadingSkillsByAgent = { ...loadingSkillsByAgent, [agentId]: false };
        });
    }

    if ((forceModels || !modelOptionsByAgent[agentId]) && !loadingModelsByAgent[agentId]) {
      loadingModelsByAgent = { ...loadingModelsByAgent, [agentId]: true };
      getModelOptions(agentId)
        .then((opts) => {
          modelOptionsByAgent = { ...modelOptionsByAgent, [agentId]: opts };
        })
        .catch(() => {
          // Non-fatal
        })
        .finally(() => {
          loadingModelsByAgent = { ...loadingModelsByAgent, [agentId]: false };
        });
    }
  }

  $effect(() => {
    if (selectedSession) {
      void ensureAgentMetadata(selectedSession.agentId);
    }
  });

  async function refreshAll() {
    loadingSessions = true;
    actionError = null;
    try {
      const [health, sessRes] = await Promise.all([
        getHostsHealth(),
        listAllSessions({ limit: 100 }),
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

  async function finalizeCompletedRun(key: string, run: ActiveRunState) {
    if (run.usage) {
      lastUsageBySession = { ...lastUsageBySession, [key]: run.usage };
    }
    historyVersions = { ...historyVersions, [key]: (historyVersions[key] ?? 0) + 1 };

    // Refresh session metadata (updated title, message count, updatedAt)
    try {
      const fresh = await getSession(run.agentId, run.sessionId);
      replaceSession({
        ...fresh,
        updatedAt: Math.max(fresh.updatedAt, Math.floor(Date.now() / 1000)),
      });
    } catch {
      // Non-fatal
    }
    // Note: completed activeRun overlay is cleared only after ChatWorkspace finishes
    // reloading persisted messages (handleHistoryLoaded), so a turn can never vanish.
  }

  function handleHistoryLoaded(key: string) {
    const current = activeRuns[key];
    if (current && current.status === 'completed' && !current.pendingSteer) {
      const next = { ...activeRuns };
      delete next[key];
      activeRuns = next;
      runIdToSessionKey.delete(current.runId);
    }
  }

  async function recoverStreamDisconnect(key: string, run: ActiveRunState) {
    if (isRunTerminal(run.status)) return;
    try {
      const polled = await getRun(run.agentId, run.runId);
      const reconciled = applyPolledRunStatus(run, polled);
      activeRuns = { ...activeRuns, [key]: reconciled };
      if (isRunTerminal(reconciled.status)) {
        await finalizeCompletedRun(key, reconciled);
        return;
      }
      if (reconciled.reconnectAttempts < 5) {
        const attempt = reconciled.reconnectAttempts + 1;
        activeRuns = {
          ...activeRuns,
          [key]: { ...reconciled, reconnectAttempts: attempt },
        };
        const delayMs = Math.min(500 * 2 ** (attempt - 1), 4000);
        const existingTimer = reconnectTimers.get(run.runId);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          reconnectTimers.delete(run.runId);
          const latest = activeRuns[key];
          if (latest && latest.runId === run.runId && !isRunTerminal(latest.status)) {
            void subscribeRunEvents(
              latest.agentId,
              latest.runId,
              latest.lastSeq !== null ? String(latest.lastSeq) : null,
            );
          }
        }, delayMs);
        reconnectTimers.set(run.runId, timer);
      }
    } catch {
      // Gateway may be restarting; retry after brief backoff if attempts remain
      if (run.reconnectAttempts < 5) {
        const attempt = run.reconnectAttempts + 1;
        activeRuns = {
          ...activeRuns,
          [key]: { ...run, reconnectAttempts: attempt },
        };
        const timer = setTimeout(() => {
          reconnectTimers.delete(run.runId);
          const latest = activeRuns[key];
          if (latest && latest.runId === run.runId && !isRunTerminal(latest.status)) {
            void recoverStreamDisconnect(key, latest);
          }
        }, Math.min(1000 * attempt, 5000));
        reconnectTimers.set(run.runId, timer);
      }
    }
  }

  function handleRunStreamEvent(payload: RunStreamPayload) {
    const key = runIdToSessionKey.get(payload.runId);
    if (!key) return;
    const prev = activeRuns[key];
    if (!prev || prev.runId !== payload.runId) return;

    const wasTerminal = isRunTerminal(prev.status);
    const wasWaitingApproval = prev.status === 'waiting_for_approval';
    const next = applyRunStreamPayload(prev, payload);
    activeRuns = { ...activeRuns, [key]: next };

    if (!wasWaitingApproval && next.status === 'waiting_for_approval') {
      notifyApprovalNeeded(next);
    }

    if (!wasTerminal && isRunTerminal(next.status)) {
      void finalizeCompletedRun(key, next);
      return;
    }

    if ((payload.kind === 'error' || payload.kind === 'closed') && !isRunTerminal(next.status)) {
      void recoverStreamDisconnect(key, next);
    }
  }

  onMount(async () => {
    try {
      unlistenRunEvents = await listenRunEvents(handleRunStreamEvent);
      const data = await getAppBootstrap();
      bootstrap = data;
      groupBy = data.config.ui.groupBy;
      orderBy = data.config.ui.orderBy;
      orderDirection = data.config.ui.orderDirection;
      density = data.config.ui.density;
      projectOrder = data.config.ui.projectOrder ?? [];
      favoriteModels = parseFavorites(data.config.ui.favoriteModels);
      await refreshAll();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  });

  onDestroy(() => {
    unlistenRunEvents?.();
    for (const timer of reconnectTimers.values()) {
      clearTimeout(timer);
    }
    reconnectTimers.clear();
  });

  function handleKeydown(e: KeyboardEvent) {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'k') {
      e.preventDefault();
      activeView = 'sessions';
      searchInput?.focus();
      searchInput?.select();
    } else if (mod && key === 'n') {
      e.preventDefault();
      newSessionPreset = null;
      showNewModal = true;
    } else if (mod && e.shiftKey && key === 'a') {
      e.preventDefault();
      jumpToNextApproval();
    } else if (mod && key === '1') {
      e.preventDefault();
      activeView = 'sessions';
    } else if (mod && key === '2') {
      e.preventDefault();
      activeView = 'crons';
    } else if (mod && key === 'r') {
      e.preventDefault();
      void refreshAll();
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
      await saveUiPreferences({ ...next, projectOrder, favoriteModels });
    } catch {
      // Non-fatal UI pref write error
    }
  }

  async function handleProjectOrderChange(next: string[]) {
    projectOrder = next;
    try {
      await saveUiPreferences({ groupBy, orderBy, orderDirection, density, projectOrder: next, favoriteModels });
    } catch {
      // Non-fatal UI pref write error
    }
  }

  /** Star or unstar a model; favorites persist with the other UI preferences. */
  async function handleToggleFavoriteModel(fav: FavoriteModel) {
    const previous = favoriteModels;
    favoriteModels = toggleFavorite(previous, fav);
    try {
      await saveUiPreferences({ groupBy, orderBy, orderDirection, density, projectOrder, favoriteModels });
    } catch (err) {
      favoriteModels = previous;
      throw err;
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

  async function handleAddProject(name: string, path: string) {
    const updated = await addProject(name, path);
    if (bootstrap) {
      bootstrap = {
        ...bootstrap,
        config: {
          ...bootstrap.config,
          projects: updated,
        },
      };
    }
    await refreshAll();
  }

  async function handleCreateSession(agentId: string, req: CreateSessionRequest) {
    const created = await createSession(agentId, req);
    sessions = [created, ...sessions];
    selectedSessionKey = sessionKey(created);
    activeView = 'sessions';
  }

  async function handleSendTurn(s: SessionSummary, text: string, attachments: ChatAttachment[]) {
    const nowSec = Math.floor(Date.now() / 1000);
    let target = s;
    if (!isWritableApiSession(target)) {
      const oldKey = sessionKey(target);
      const forked = await forkSession(target.agentId, target.id);
      const mergedFork: SessionSummary = {
        ...forked,
        projectName: forked.projectName || target.projectName,
        projectInferred: forked.cwd ? false : (forked.projectInferred ?? target.projectInferred),
        cwd: forked.cwd ?? target.cwd,
        pinned: target.pinned || forked.pinned,
        updatedAt: nowSec,
      };
      // Replace the ended/branched parent row in-place so no duplicate ghost session appears
      sessions = [mergedFork, ...sessions.filter((item) => sessionKey(item) !== oldKey)];
      selectedSessionKey = sessionKey(mergedFork);
      target = mergedFork;
    } else {
      replaceSession({ ...target, updatedAt: nowSec });
    }

    const key = sessionKey(target);
    const input = buildRunInputPayload(text, attachments);
    const idempotencyKey = `iris-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const body: Record<string, unknown> = {
      session_id: target.id,
      input,
    };

    const res = await startRun(target.agentId, body, idempotencyKey);
    const runId = res.run_id;
    if (!runId) {
      throw new Error('Gateway did not return a run_id.');
    }

    const initial = createInitialRunState({
      runId,
      agentId: target.agentId,
      sessionId: target.id,
      userText: text,
      attachments,
    });
    runIdToSessionKey.set(runId, key);
    activeRuns = { ...activeRuns, [key]: initial };

    await subscribeRunEvents(target.agentId, runId, null);
  }

  async function handleSteerTurn(s: SessionSummary, text: string) {
    const key = sessionKey(s);
    const run = activeRuns[key];
    if (!run || isRunTerminal(run.status)) return;

    await steerRun(s.agentId, run.runId, { input: text });
    activeRuns = {
      ...activeRuns,
      [key]: { ...run, steers: [...run.steers, text] },
    };
  }

  async function handleStopTurn(s: SessionSummary) {
    const key = sessionKey(s);
    const run = activeRuns[key];
    if (!run || isRunTerminal(run.status)) return;
    await stopRun(s.agentId, run.runId);
  }

  async function handleApproveTurn(s: SessionSummary, choice: string) {
    const key = sessionKey(s);
    const run = activeRuns[key];
    if (!run?.pendingApproval) return;

    const body: Record<string, unknown> = { choice };
    if (run.pendingApproval.requestId) {
      body.request_id = run.pendingApproval.requestId;
    }
    await approveRun(s.agentId, run.runId, body);
  }

  async function handleSelectModel(
    s: SessionSummary,
    selection: { provider: string; model: string; reasoningEffort?: string },
  ) {
    const body: Record<string, unknown> = {
      provider: selection.provider,
      model: selection.model,
    };
    if (selection.reasoningEffort) {
      body.model_options = { reasoning_effort: selection.reasoningEffort };
    }
    await setSessionModel(s.agentId, s.id, body);
    replaceSession({
      ...s,
      model: selection.model,
      provider: selection.provider,
    });
  }

  function jumpToNextApproval() {
    const waiting = Object.values(activeRuns).find((r) => r.status === 'waiting_for_approval');
    if (waiting) {
      selectedSessionKey = waiting.sessionKey;
      activeView = 'sessions';
    }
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
        <img
          src="/iris-icon.png"
          alt="Iris"
          class="h-5 w-5 rounded-[5px] object-cover"
        />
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

      {#if pendingApprovalsCount > 0}
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-full border border-amber-500/50 bg-amber-950/60 px-2.5 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-900/60"
          onclick={jumpToNextApproval}
        >
          <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400"></span>
          {pendingApprovalsCount} Approval{pendingApprovalsCount === 1 ? '' : 's'} Pending
        </button>
      {/if}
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

      <AccountSwitcherPill onReconnected={refreshAll} />
    </div>
  </header>

  <DeployBanner activeRunsCount={inFlightRunsCount} onGatewayRestarted={refreshAll} />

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
        projects={bootstrap.config.projects}
        sessions={sessionsWithLiveStatus}
        errors={fetchErrors}
        loading={loadingSessions}
        {selectedSessionKey}
        {hostFilter}
        {groupBy}
        {orderBy}
        {orderDirection}
        {density}
        {projectOrder}
        bind:searchInput
        onSelectSession={(s) => {
          selectedSessionKey = sessionKey(s);
          activeView = 'sessions';
        }}
        onNewSession={(preset) => {
          newSessionPreset = preset ?? null;
          showNewModal = true;
        }}
        onAddProject={handleAddProject}
        onRefresh={refreshAll}
        onHostFilterChange={(id) => (hostFilter = id)}
        onDialsChange={handleDialsChange}
        onProjectOrderChange={handleProjectOrderChange}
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
        {#if bootstrap}
          <CronsWorkspace hosts={bootstrap.config.hosts} agents={bootstrap.config.agents} />
        {/if}
      {:else if selectedSession}
        {@const selKey = sessionKey(selectedSession)}
        <ChatWorkspace
          session={selectedSession}
          hostName={hostNameFor(selectedSession.hostId)}
          activeRun={activeRuns[selKey] ?? null}
          historyVersion={historyVersions[selKey] ?? 0}
          lastUsage={lastUsageBySession[selKey] ?? null}
          draft={draftsBySession[selKey] ?? ''}
          attachments={attachmentsBySession[selKey] ?? []}
          skills={skillsByAgent[selectedSession.agentId] ?? []}
          loadingSkills={Boolean(loadingSkillsByAgent[selectedSession.agentId])}
          modelOptions={modelOptionsByAgent[selectedSession.agentId] ?? null}
          loadingModelOptions={Boolean(loadingModelsByAgent[selectedSession.agentId])}
          onDraftChange={(text) => {
            draftsBySession = { ...draftsBySession, [selKey]: text };
          }}
          onAttachmentsChange={(items) => {
            attachmentsBySession = { ...attachmentsBySession, [selKey]: items };
          }}
          onSend={(text, atts) => handleSendTurn(selectedSession, text, atts)}
          onSteer={(text) => handleSteerTurn(selectedSession, text)}
          onStop={() => handleStopTurn(selectedSession)}
          onApprove={(choice) => handleApproveTurn(selectedSession, choice)}
          onDismissRun={() => {
            const next = { ...activeRuns };
            delete next[selKey];
            activeRuns = next;
          }}
          onSelectModel={(sel) => handleSelectModel(selectedSession, sel)}
          onRefreshModels={() => void ensureAgentMetadata(selectedSession.agentId, true)}
          {favoriteModels}
          onToggleFavoriteModel={handleToggleFavoriteModel}
          onNewSession={() => {
            newSessionPreset = {
              agentId: selectedSession.agentId,
              projectPath: resolveProjectPathForSession(
                selectedSession,
                bootstrap?.config.projects ?? [],
                bootstrap?.config.agents ?? [],
              ),
            };
            showNewModal = true;
          }}
          onForkSession={() => handleFork(selectedSession)}
          onRenameSession={(title) => handleRename(selectedSession, title)}
          onHistoryLoaded={() => handleHistoryLoaded(selKey)}
        />
      {:else}
        <div class="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <div class="max-w-md space-y-3">
            <h1 class="text-xl font-semibold tracking-tight text-zinc-100">Iris Workspace</h1>
            <p class="text-xs leading-relaxed text-zinc-400">
              Select any session on the left to chat, or press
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
    defaultAgentId={newSessionPreset?.agentId ?? selectedSession?.agentId ?? bootstrap.config.agents[0]?.id ?? null}
    defaultProjectPath={modalDefaultProjectPath}
    onClose={() => {
      showNewModal = false;
      newSessionPreset = null;
    }}
    onCreate={handleCreateSession}
  />
{/if}
