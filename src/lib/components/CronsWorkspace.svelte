<script lang="ts">
  import { agentColorStyle } from '../agentColor';
  import { onDestroy, onMount, untrack } from 'svelte';
  import {
    chatJobStatus,
    failedFirst,
    JOB_STATUS_LABEL,
    jobLastRunFailed,
    jobStopped,
    lastRunVerdict,
    runOfLastResult,
    runResultLine,
    type JobVerdict,
  } from '../chatJobs';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import { openContextMenu } from '../contextMenu.svelte';
  import {
    createJob,
    deleteJob,
    getSessionMessages,
    listAgentJobs,
    listJobRuns,
    listenCronChanged,
    patchJob,
    pauseJob,
    resumeJob,
    runJobNow,
  } from '../ipc';
  import {
    DEFAULT_PICK,
    describeJobSchedule,
    HOUR_STEPS,
    isOneTimeJob,
    nextRunOfPick,
    pickFromSchedule,
    scheduleAsWritten,
    scheduleFromPick,
    scheduleSource,
    scheduleWords,
    WEEKDAY_OPTIONS,
    WHEN_MODES,
    type WhenMode,
    type WhenPick,
  } from '../jobSchedule';
  import { isLocalBaseUrl } from '../settings/workspace';
  import { messagesFromResponse } from '../sessionTitles';
  import { onEventsMissed } from '../transport';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import type { AgentConfig, AgentFetchError, HostConfig, JobRecord } from '../types';
  import ModelLabel from './ModelLabel.svelte';
  import RailToggleButton from './RailToggleButton.svelte';

  /** An example in the right format that is likely to be the wanted one; never sent. */
  const TIMEZONE_HINT = `e.g. ${new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'}`;

  interface Props {
    hosts: HostConfig[];
    agents: AgentConfig[];
    /** Whether the workspace rail is open, for the toggle at the right end of the header. */
    railOpen?: boolean;
    /** Open or close the workspace rail. Without it the header has no toggle. */
    onToggleRail?: (() => void) | null;
    /** One job to show on its own, asked for from a chat's job chip. Taken once. */
    focusJob?: { agentId: string; jobId: string } | null;
    /** Called once `focusJob` has been taken, so it is not applied again on a later visit. */
    onFocusJobTaken?: (() => void) | null;
    /** Show the chat a run left behind. Without it a result has no **Open run**. */
    onOpenRun?: ((run: { agentId: string; sessionId: string }) => void) | null;
  }

  let {
    hosts,
    agents,
    railOpen = false,
    onToggleRail = null,
    focusJob = null,
    onFocusJobTaken = null,
    onOpenRun = null,
  }: Props = $props();

  /** While set, the list shows only this job, with a way back to all of them. */
  let focusedJob = $state<{ agentId: string; jobId: string } | null>(null);
  $effect(() => {
    if (!focusJob) return;
    focusedJob = { agentId: focusJob.agentId, jobId: focusJob.jobId };
    untrack(() => onFocusJobTaken?.());
  });

  let jobs = $state<JobRecord[]>([]);
  let errors = $state<AgentFetchError[]>([]);
  let loading = $state(false);
  let pendingAgents = $state<AgentConfig[]>([]);
  const pendingLabel = $derived(
    pendingAgents.length === 1 ? pendingAgents[0].name : `${pendingAgents.length} agents`,
  );
  const initialLoading = $derived(loading && jobs.length === 0 && errors.length === 0);
  let busyKey = $state<string | null>(null);
  let feedback = $state<{ kind: 'ok' | 'err'; text: string } | null>(null);

  let search = $state('');
  let hostFilter = $state('');
  let agentFilter = $state('');
  let statusFilter = $state<'all' | 'active' | 'paused'>('all');

  // Create / Edit Modal state
  let modalOpen = $state(false);
  let editingJob = $state<JobRecord | null>(null);
  let formAgentId = $state('');
  let formName = $state('');
  let formPick = $state<WhenPick>({ ...DEFAULT_PICK });
  let formPrompt = $state('');
  let formTimezone = $state('');
  let formSaving = $state(false);
  let formError = $state<string | null>(null);

  function jobKey(j: JobRecord): string {
    return `${j.agentId}:${j.id}`;
  }

  function hostNameFor(hostId: string): string {
    return hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  function agentColorFor(agentId: string): string {
    return agents.find((a) => a.id === agentId)?.color ?? '#6366f1';
  }

  function extractTimezone(j: JobRecord): string {
    if (typeof j.timezone === 'string' && j.timezone.trim()) {
      return j.timezone.trim();
    }
    if (j.schedule && typeof j.schedule === 'object' && 'timezone' in j.schedule) {
      const tz = (j.schedule as { timezone?: unknown }).timezone;
      if (typeof tz === 'string' && tz.trim()) return tz.trim();
    }
    return '';
  }

  function formatIsoShort(iso: string | null): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  const visibleAgents = $derived(
    hostFilter ? agents.filter((a) => a.hostId === hostFilter) : agents,
  );

  const filteredJobs = $derived.by(() => {
    const focus = focusedJob;
    if (focus) return jobs.filter((j) => j.agentId === focus.agentId && j.id === focus.jobId);
    const q = search.trim().toLowerCase();
    const matching = jobs.filter((j) => {
      if (hostFilter && j.hostId !== hostFilter) return false;
      if (agentFilter && j.agentId !== agentFilter) return false;
      if (statusFilter === 'active' && jobStopped(j)) return false;
      if (statusFilter === 'paused' && jobStopped(j) !== 'paused') return false;
      if (q) {
        const hay = [
          j.name ?? '',
          j.prompt ?? '',
          j.agentName,
          j.scheduleDisplay ?? '',
          describeJobSchedule(j).text,
          j.id,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return failedFirst(matching);
  });

  // --- The last run of each job --------------------------------------------------------------

  /** What the run history says about the run at `lastRunAt`. */
  interface LastRun {
    lastRunAt: string;
    history: 'read' | 'unsupported' | 'failed';
    /** A run was found; `sessionId` is null when it left no chat. */
    run: { sessionId: string | null } | null;
    /** The first line of its reply. */
    line: string | null;
  }

  let lastRuns = $state<Record<string, LastRun>>({});
  /** How many histories are read at once. */
  const RUN_READERS = 4;
  /** Bumped by every read of the list and by leaving the page, which ends the reads of the one before. */
  let runsGeneration = 0;
  let closed = false;

  async function readLastRun(job: JobRecord, lastRunAt: string, ended: () => boolean): Promise<LastRun> {
    const found: LastRun = { lastRunAt, history: 'read', run: null, line: null };
    try {
      const history = await listJobRuns(job.agentId, job.id);
      if (!history.supported) return { ...found, history: 'unsupported' };
      found.run = runOfLastResult(job, history.runs);
    } catch {
      return { ...found, history: 'failed' };
    }
    if (!ended() && found.run?.sessionId && lastRunVerdict(job)?.verdict === 'ok') {
      try {
        const raw = await getSessionMessages(job.agentId, found.run.sessionId, 1);
        found.line = runResultLine(messagesFromResponse(raw));
      } catch {
        // The run can still be opened; its row says that it finished.
      }
    }
    return found;
  }

  const runQueue: JobRecord[] = [];
  let activeRunReaders = 0;

  /** Read the last run of newly loaded jobs that have a new one, up to `RUN_READERS` at a time. */
  function enqueueLastRuns(batch: readonly JobRecord[], generation: number) {
    if (closed || generation !== runsGeneration) return;
    for (const job of batch) {
      const key = jobKey(job);
      const known = lastRuns[key];
      if (
        job.lastRunAt &&
        (known?.lastRunAt !== job.lastRunAt || known.history === 'failed') &&
        !runQueue.some((queued) => jobKey(queued) === key)
      ) {
        runQueue.push(job);
      }
    }
    const ended = () => closed || generation !== runsGeneration;
    while (activeRunReaders < RUN_READERS && runQueue.length > 0) {
      activeRunReaders += 1;
      void (async () => {
        try {
          while (!ended()) {
            const job = runQueue.shift();
            if (!job) break;
            const found = await readLastRun(job, job.lastRunAt!, ended);
            if (ended()) return;
            lastRuns[jobKey(job)] = found;
          }
        } finally {
          if (generation === runsGeneration) activeRunReaders -= 1;
        }
      })();
    }
  }

  /** The run history of the job's present `lastRunAt`; undefined until it is read. */
  function lastRunOf(job: JobRecord): LastRun | undefined {
    const known = lastRuns[jobKey(job)];
    return known && known.lastRunAt === job.lastRunAt ? known : undefined;
  }

  const VERDICT: Record<JobVerdict, { mark: string; spoken: string; ink: string }> = {
    ok: { mark: '✓', spoken: 'Last run succeeded:', ink: 'var(--ok-ink)' },
    failed: { mark: '✕', spoken: 'Last run failed:', ink: 'var(--err-ink)' },
    unknown: { mark: '–', spoken: 'Last run:', ink: 'var(--text-muted)' },
  };

  // In a compact window the three filters open under the search.
  let filtersOpen = $state(false);
  const filtersOn = $derived([hostFilter, agentFilter, statusFilter !== 'all'].filter(Boolean).length);
  const FILTER = $derived(`compact:order-3 compact:basis-28 compact:flex-1 ${filtersOpen ? '' : 'compact:hidden'}`);

  function openJobMenu(job: JobRecord, event: MouseEvent & { currentTarget: HTMLButtonElement }) {
    const rect = event.currentTarget.getBoundingClientRect();
    openContextMenu({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom) + 4,
      label: 'Job actions',
      items: [
        { id: 'edit', label: 'Edit', icon: 'pencil', run: () => openEditModal(job) },
        { id: 'delete', label: 'Delete', icon: 'trash', destructive: true, run: () => confirmDeleteJob(job) },
      ],
      viaKeyboard: event.detail === 0,
      opener: event.currentTarget,
    });
  }

  const jobsByAgent = new Map<string, JobRecord[]>();
  const errorsByAgent = new Map<string, AgentFetchError>();
  const pendingAgentIds = new Set<string>();
  const agentGenerations = new Map<string, number>();
  let jobsGeneration = 0;

  function syncJobSnapshots() {
    const nextJobs: JobRecord[] = [];
    const nextErrors: AgentFetchError[] = [];
    const nextPending: AgentConfig[] = [];
    for (const agent of agents) {
      const list = jobsByAgent.get(agent.id);
      if (list) nextJobs.push(...list);
      const err = errorsByAgent.get(agent.id);
      if (err) nextErrors.push(err);
      if (pendingAgentIds.has(agent.id)) nextPending.push(agent);
    }
    jobs = nextJobs;
    errors = nextErrors;
    pendingAgents = nextPending;
    loading = nextPending.length > 0;
  }

  async function loadAgentJobs(agent: AgentConfig, gen: number, runGen: number) {
    try {
      const list = await listAgentJobs(agent.id);
      if (closed || agentGenerations.get(agent.id) !== gen) return;
      jobsByAgent.set(agent.id, list);
      errorsByAgent.delete(agent.id);
      pendingAgentIds.delete(agent.id);
      syncJobSnapshots();
      enqueueLastRuns(list, runGen);
    } catch (err) {
      if (closed || agentGenerations.get(agent.id) !== gen) return;
      jobsByAgent.delete(agent.id);
      errorsByAgent.set(agent.id, {
        hostId: agent.hostId,
        agentId: agent.id,
        agentName: agent.name,
        message: err instanceof Error ? err.message : String(err),
      });
      pendingAgentIds.delete(agent.id);
      syncJobSnapshots();
    }
  }

  async function refreshAgents(targets: readonly AgentConfig[], full: boolean) {
    if (full) {
      const activeIds = new Set(targets.map((a) => a.id));
      for (const id of [...jobsByAgent.keys()]) if (!activeIds.has(id)) jobsByAgent.delete(id);
      for (const id of [...pendingAgentIds]) if (!activeIds.has(id)) pendingAgentIds.delete(id);
      for (const id of [...agentGenerations.keys()]) if (!activeIds.has(id)) agentGenerations.delete(id);
      errorsByAgent.clear();
      runsGeneration += 1;
      runQueue.length = 0;
      activeRunReaders = 0;
    } else {
      for (const agent of targets) errorsByAgent.delete(agent.id);
    }
    const gen = ++jobsGeneration;
    const runGen = runsGeneration;
    if (targets.length === 0) {
      syncJobSnapshots();
      return;
    }
    for (const agent of targets) {
      agentGenerations.set(agent.id, gen);
      pendingAgentIds.add(agent.id);
    }
    syncJobSnapshots();
    await Promise.all(targets.map((agent) => loadAgentJobs(agent, gen, runGen)));
  }

  async function refreshJobs(onlyAgentId?: string) {
    if (!onlyAgentId) feedback = null;
    const targets = onlyAgentId ? agents.filter((a) => a.id === onlyAgentId) : [...agents];
    await refreshAgents(targets, !onlyAgentId);
  }

  function openCreateModal() {
    editingJob = null;
    formAgentId = agentFilter || agents[0]?.id || '';
    formName = '';
    formPick = { ...DEFAULT_PICK };
    formPrompt = '';
    formTimezone = '';
    formError = null;
    modalOpen = true;
  }

  function openEditModal(job: JobRecord) {
    editingJob = job;
    formAgentId = job.agentId;
    formName = job.name ?? '';
    formPick = pickFromSchedule(scheduleSource(job));
    formPrompt = job.prompt ?? '';
    formTimezone = extractTimezone(job);
    formError = null;
    modalOpen = true;
  }

  /**
   * The schedule to send. A setting that still means what the job has keeps the job's own
   * wording: `every 2h` counts from the job's start, which no setting of the picker says.
   * What Custom holds is sent as typed.
   */
  const formSchedule = $derived.by(() => {
    const picked = scheduleFromPick(formPick);
    if (!editingJob || formPick.mode === 'custom') return picked;
    const source = scheduleSource(editingJob);
    return picked !== null && picked === scheduleFromPick(pickFromSchedule(source)) ? source : picked;
  });

  /** Without a time zone the gateway's own clock counts, which only a gateway here shares. */
  const formNextRun = $derived.by(() => {
    const agent = agents.find((a) => a.id === formAgentId);
    const host = hosts.find((h) => h.id === agent?.hostId);
    if (!formTimezone.trim() && !isLocalBaseUrl(host?.baseUrl ?? '')) return null;
    return nextRunOfPick(formPick, new Date(), formTimezone);
  });

  const formCustomWords = $derived(formPick.mode === 'custom' ? scheduleWords(formPick.custom) : null);

  function chooseWhen(mode: WhenMode) {
    // Custom opens on the code of the setting it replaces.
    if (mode === 'custom' && formPick.mode !== 'custom') formPick.custom = formSchedule ?? '';
    formPick.mode = mode;
  }

  function handleModalKeydown(e: KeyboardEvent) {
    if (!modalOpen) return;
    if (e.key === 'Escape' && !formSaving) {
      e.preventDefault();
      modalOpen = false;
    }
  }

  async function handleSaveModal(e: SubmitEvent) {
    e.preventDefault();
    if (!formName.trim() || !formSchedule || !formPrompt.trim()) {
      formError = 'Name, schedule, and prompt are required.';
      return;
    }
    formSaving = true;
    formError = null;
    try {
      const body: Record<string, unknown> = {
        name: formName.trim(),
        schedule: formSchedule,
        prompt: formPrompt.trim(),
      };
      // The moment of a job that runs once may have passed; the gateway refuses it as a new one.
      if (editingJob && isOneTimeJob(editingJob) && formSchedule === scheduleSource(editingJob)) {
        delete body.schedule;
      }
      const tz = formTimezone.trim();
      if (tz) {
        body.timezone = tz;
      } else if (editingJob && extractTimezone(editingJob)) {
        body.timezone = '';
      }
      if (editingJob) {
        await patchJob(editingJob.agentId, editingJob.id, body);
        feedback = { kind: 'ok', text: `Updated "${formName.trim()}".` };
      } else {
        await createJob(formAgentId, body);
        feedback = { kind: 'ok', text: `Created job "${formName.trim()}".` };
      }
      const targetAgentId = editingJob ? editingJob.agentId : formAgentId;
      modalOpen = false;
      await refreshJobs(targetAgentId);
    } catch (err) {
      formError = err instanceof Error ? err.message : String(err);
    } finally {
      formSaving = false;
    }
  }

  async function runAction(job: JobRecord, label: string, fn: () => Promise<unknown>) {
    busyKey = jobKey(job);
    feedback = null;
    try {
      await fn();
      feedback = { kind: 'ok', text: `${label}: "${job.name ?? job.id}"` };
      await refreshJobs(job.agentId);
    } catch (err) {
      feedback = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    } finally {
      busyKey = null;
    }
  }

  async function confirmDeleteJob(job: JobRecord) {
    const confirmed = await confirmDialog({
      title: 'Delete scheduled job?',
      message: `${quoteSubject(job.name || job.id, 'This job')} will be deleted from ${job.agentName} and will no longer run.`,
      detail: 'This cannot be undone.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (confirmed) await runAction(job, 'Deleted', () => deleteJob(job.agentId, job.id));
  }

  let unlistenCronChanged: UnlistenFn | null = null;
  let cronPushTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPushAll = false;
  const pendingPushHosts = new Set<string>();

  function refreshJobsSoon(hostId?: string) {
    if (hostId) pendingPushHosts.add(hostId);
    else pendingPushAll = true;
    if (cronPushTimer) clearTimeout(cronPushTimer);
    cronPushTimer = setTimeout(() => {
      cronPushTimer = null;
      const all = pendingPushAll;
      const hostIds = [...pendingPushHosts];
      pendingPushAll = false;
      pendingPushHosts.clear();
      if (all) {
        void refreshJobs();
      } else {
        const matching = agents.filter((a) => hostIds.includes(a.hostId));
        if (matching.length > 0) void refreshAgents(matching, false);
      }
    }, 250);
  }
  const stopMissed = onEventsMissed(() => refreshJobsSoon());

  onMount(() => {
    void refreshJobs();
    void Promise.resolve(listenCronChanged((event) => refreshJobsSoon(event?.hostId))).then((unsub) => {
      if (closed) {
        if (typeof unsub === 'function') unsub();
        return;
      }
      if (typeof unsub === 'function') unlistenCronChanged = unsub;
    });
  });

  onDestroy(() => {
    closed = true;
    jobsGeneration += 1;
    agentGenerations.clear();
    runsGeneration += 1;
    runQueue.length = 0;
    unlistenCronChanged?.();
    stopMissed();
    if (cronPushTimer) clearTimeout(cronPushTimer);
  });
</script>

<svelte:window onkeydown={handleModalKeydown} />

<div class="flex min-h-0 flex-1 flex-col bg-transparent" data-phone-ui>
  <!-- Header & Filter Strip. In a compact window it is one row of flex items: the title with the
       main buttons, then the search with the filters folded behind a button. -->
  <div class="iris-chat-header flex shrink-0 flex-wrap items-center justify-between gap-2 px-5 py-3 compact:px-3 compact:py-2">
    <div class="compact:min-w-0 compact:flex-1">
      <h1 class="text-sm font-semibold iris-ink">Scheduled Jobs <span class="compact:hidden">(All Hosts)</span></h1>
      <p class="text-scaled-[11px] iris-dim">
        {filteredJobs.length} of {jobs.length} job{jobs.length === 1 ? '' : 's'} across {hosts.length} host{hosts.length === 1 ? '' : 's'}
        {#if pendingAgents.length > 0}
          <span data-crons-pending> · Checking {pendingLabel}…</span>
        {/if}
      </p>
    </div>

    <div class="flex flex-wrap items-center gap-1.5 text-xs compact:contents">
      <input
        bind:value={search}
        type="text"
        placeholder="Search jobs…"
        class="iris-input w-44 px-2.5 py-1 text-xs compact:order-1 compact:min-w-0 compact:flex-1 compact:basis-40 compact:max-md:basis-[calc(100%-8rem)]"
      />

      <button
        type="button"
        class="{filtersOn > 0 ? 'iris-control-active' : 'iris-control'} hidden shrink-0 px-3 compact:order-2 compact:block"
        aria-expanded={filtersOpen}
        data-crons-filters
        onclick={() => (filtersOpen = !filtersOpen)}
      >
        Filters{filtersOn > 0 ? ` (${filtersOn})` : ''}
      </button>

      {#if filtersOpen}
        <!-- The filters start a line of their own instead of squeezing the title. -->
        <span class="hidden compact:order-3 compact:block compact:basis-full" aria-hidden="true"></span>
      {/if}

      <select
        bind:value={hostFilter}
        onchange={() => {
          if (hostFilter && agentFilter && !agents.some((a) => a.id === agentFilter && a.hostId === hostFilter)) {
            agentFilter = '';
          }
        }}
        aria-label="Host"
        class="iris-control px-2 py-1 text-xs {FILTER}"
      >
        <option value="">All hosts</option>
        {#each hosts as h}
          <option value={h.id}>{h.name}</option>
        {/each}
      </select>

      <select
        bind:value={agentFilter}
        aria-label="Agent"
        class="iris-control px-2 py-1 text-xs {FILTER}"
      >
        <option value="">All agents</option>
        {#each visibleAgents as a}
          <option value={a.id}>{a.name}</option>
        {/each}
      </select>

      <select
        bind:value={statusFilter}
        aria-label="State"
        class="iris-control px-2 py-1 text-xs {FILTER}"
      >
        <option value="all">All states</option>
        <option value="active">Active</option>
        <option value="paused">Paused</option>
      </select>

      <button
        type="button"
        class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
        onclick={() => void refreshJobs()}
      >
        {initialLoading ? '…' : '↻'} <span class={initialLoading ? 'sr-only' : 'compact:sr-only'}>Refresh</span>
      </button>

      <button
        type="button"
        class="iris-btn-primary px-3 py-1 text-xs"
        onclick={openCreateModal}
      >
        + New Job
      </button>

      {#if onToggleRail}
        <RailToggleButton open={railOpen} onToggle={onToggleRail} class="ml-1" />
      {/if}
    </div>
  </div>

  {#if feedback}
    <div
      class="flex items-center justify-between px-5 py-1.5 text-xs {feedback.kind === 'ok'
        ? 'iris-tint-ok'
        : 'iris-tint-err'}"
    >
      <span>{feedback.text}</span>
      <button type="button" class="iris-wash-hover rounded px-1.5" onclick={() => (feedback = null)}>×</button>
    </div>
  {/if}

  {#if focusedJob}
    <div class="iris-tint-accent flex items-center justify-between gap-2 px-5 py-1.5 text-xs" data-crons-focus>
      <span>Showing one job, opened from a chat.</span>
      <button
        type="button"
        class="iris-wash-hover rounded px-1.5 font-medium"
        onclick={() => (focusedJob = null)}
      >
        Show all jobs
      </button>
    </div>
  {/if}

  {#if errors.length > 0}
    <div class="iris-tint-warn px-5 py-1.5 text-scaled-[11px]">
      Could not read jobs from {errors.length} agent{errors.length === 1 ? '' : 's'}: {errors.map((e) => e.agentName).join(', ')}
    </div>
  {/if}

  <!-- Job Rows -->
  <div class="flex-1 overflow-y-auto px-5 py-4 compact:px-3 compact:py-3">
    {#if loading && (jobs.length === 0 || (focusedJob !== null && pendingAgents.some((a) => a.id === focusedJob?.agentId)))}
      <div class="space-y-2">
        {#each [1, 2, 3, 4] as _}
          <div class="iris-skeleton h-16 animate-pulse rounded-xl"></div>
        {/each}
      </div>
    {:else if filteredJobs.length === 0}
      <div class="iris-card mx-auto mt-12 max-w-md p-6 text-center text-xs iris-muted">
        {#if focusedJob}
          <p class="font-medium iris-ink">This job is no longer listed</p>
          <p class="mt-1 iris-dim">It may have been deleted, or its gateway could not be read.</p>
        {:else}
          <p class="font-medium iris-ink">No matching scheduled jobs</p>
          <p class="mt-1 iris-dim">
            {jobs.length > 0 ? 'Adjust your filters to see other jobs.' : 'Create a new scheduled job for any connected agent.'}
          </p>
        {/if}
      </div>
    {:else}
      <div class="space-y-2.5">
        {#each filteredJobs as job (jobKey(job))}
          {@const status = chatJobStatus(job)}
          {@const stopped = jobStopped(job)}
          {@const isBusy = busyKey === jobKey(job)}
          {@const color = agentColorFor(job.agentId)}
          {@const failed = jobLastRunFailed(job)}
          {@const schedule = describeJobSchedule(job)}
          {@const verdict = lastRunVerdict(job)}
          {@const lastRun = lastRunOf(job)}
          <div
            class="iris-card iris-card-hover p-3.5 {isBusy ? 'opacity-60' : ''}"
            data-job={job.id}
          >
            <!-- In a compact window the job takes the full width and its actions the line below. -->
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1 compact:basis-full">
                <div class="flex flex-wrap items-center gap-2">
                  {#if failed}
                    <span class="iris-tint-err inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-scaled-[10px] font-medium">
                      <span class="iris-dot-err h-1.5 w-1.5 rounded-full"></span>
                      Last run failed
                    </span>
                  {/if}
                  <!-- After a failure the plain "scheduled" says nothing more. -->
                  {#if !failed || status !== 'scheduled'}
                    <span
                      class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-scaled-[10px] font-medium {status === 'paused'
                        ? 'iris-tint-warn'
                        : status === 'ended'
                          ? 'iris-pill iris-muted'
                          : 'iris-tint-ok'}"
                      data-job-status={status}
                    >
                      {#if status !== 'ended'}
                        <span
                          class="h-1.5 w-1.5 rounded-full {status === 'paused' ? 'iris-dot-warn' : 'iris-dot-ok'}"
                        ></span>
                      {/if}
                      {(status === 'scheduled' && job.state) || JOB_STATUS_LABEL[status]}
                    </span>
                  {/if}

                  <span class="text-xs font-semibold iris-ink">
                    {job.name || job.id}
                  </span>

                  <span
                    class="iris-agent-name inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-scaled-[10px] font-medium"
                    style="{agentColorStyle(color)}; background-color: {color}24; box-shadow: inset 0 0 0 1px {color}44;"
                  >
                    {job.agentName}
                  </span>

                  <span class="iris-pill px-2 py-0.5 text-scaled-[10px] iris-muted">
                    {hostNameFor(job.hostId)}
                  </span>

                  <span
                    class="iris-pill px-2 py-0.5 text-scaled-[10px] iris-text {schedule.plain ? '' : 'font-mono'}"
                    title={scheduleAsWritten(job)}
                    data-job-schedule
                  >
                    {schedule.text}
                  </span>
                  {#if extractTimezone(job)}
                    <span class="iris-pill px-2 py-0.5 font-mono text-scaled-[10px] iris-muted">
                      {extractTimezone(job)}
                    </span>
                  {/if}
                </div>

                {#if job.prompt}
                  <p class="mt-1.5 line-clamp-2 text-xs leading-relaxed iris-muted">
                    {job.prompt}
                  </p>
                {/if}

                {#if stopped === 'paused' && job.pausedReason}
                  <p class="mt-1 text-scaled-[11px]" style="color: var(--warn-ink);">
                    Paused reason: {job.pausedReason}
                  </p>
                {/if}

                <div class="mt-2 flex flex-wrap items-center gap-4 font-mono text-scaled-[10.5px] iris-dim">
                  <span>Next: <span class="iris-text">{stopped === 'paused' ? 'when resumed' : formatIsoShort(job.nextRunAt)}</span></span>
                  <span>Last: <span class="iris-muted">{formatIsoShort(job.lastRunAt)}</span></span>
                  {#if job.model}
                    <span class="inline-flex min-w-0 items-center gap-1.5">
                      Model:
                      <ModelLabel model={job.model} size="dense" class="font-sans iris-muted" />
                    </span>
                  {/if}
                </div>

                {#if verdict}
                  {@const look = VERDICT[verdict.verdict]}
                  <div class="mt-2 flex items-start gap-2 text-xs" data-last-run={verdict.verdict}>
                    <span class="shrink-0" style="color: {look.ink};" aria-hidden="true">{look.mark}</span>
                    <p class="min-w-0 leading-relaxed iris-muted [overflow-wrap:anywhere]">
                      <span class="sr-only">{look.spoken}</span>
                      <span style={verdict.verdict === 'failed' ? `color: ${look.ink};` : ''}>
                        {(verdict.verdict === 'ok' && lastRun?.line) || verdict.text}
                      </span>
                      {#if lastRun?.run?.sessionId && onOpenRun}
                        {@const sessionId = lastRun.run.sessionId}
                        <button
                          type="button"
                          class="iris-accent-ink iris-focus-ring ml-1 rounded font-medium hover:underline compact:-my-1.5 compact:px-1 compact:py-1.5"
                          aria-label={`Open run of ${job.name || job.id}`}
                          onclick={() => onOpenRun({ agentId: job.agentId, sessionId })}
                        >
                          Open run
                        </button>
                      {:else if lastRun?.run}
                        <span class="ml-1 iris-dim">This run left no chat.</span>
                      {:else if lastRun?.history === 'unsupported'}
                        <span class="ml-1 iris-dim">Run history unavailable</span>
                      {:else if lastRun?.history === 'failed'}
                        <span class="ml-1 iris-dim">Run history could not be read</span>
                      {/if}
                    </p>
                  </div>
                {/if}
              </div>

              <!-- Row Actions -->
              <div class="flex shrink-0 items-center gap-1.5 text-scaled-[11px] compact:gap-2 compact:text-xs compact:[&>button]:px-3.5 compact:[&>button]:py-2">
                <!-- The gateway refuses to run, pause or resume a job that used up its runs. -->
                {#if stopped !== 'ended'}
                  <button
                    type="button"
                    disabled={isBusy}
                    class="iris-tint-accent rounded-lg px-2.5 py-1 transition hover:opacity-90 disabled:opacity-50"
                    onclick={() =>
                      void runAction(job, 'Triggered run', () => runJobNow(job.agentId, job.id))}
                  >
                    ▶ Run Now
                  </button>

                  {#if stopped === 'paused'}
                    <button
                      type="button"
                      disabled={isBusy}
                      class="iris-btn-ok px-2.5 py-1 disabled:opacity-50"
                      onclick={() =>
                        void runAction(job, 'Resumed', () => resumeJob(job.agentId, job.id))}
                    >
                      Resume
                    </button>
                  {:else}
                    <button
                      type="button"
                      disabled={isBusy}
                      class="iris-btn-warn px-2.5 py-1 disabled:opacity-50"
                      onclick={() =>
                        void runAction(job, 'Paused', () => pauseJob(job.agentId, job.id))}
                    >
                      Pause
                    </button>
                  {/if}
                {/if}

                <button
                  type="button"
                  disabled={isBusy}
                  class="iris-control px-2 py-1 disabled:opacity-50"
                  aria-label={`More actions for ${job.name || job.id}`}
                  title="More actions"
                  aria-haspopup="menu"
                  onclick={(event) => openJobMenu(job, event)}
                >
                  ⋯
                </button>
              </div>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</div>

<!-- Create / Edit Job Modal -->
{#if modalOpen}
  <div
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !formSaving) modalOpen = false;
    }}
  >
    <div
      class="iris-float w-full max-w-lg p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cron-job-modal-title"
    >
      <div class="mb-4 flex items-center justify-between" data-dialog-head>
        <h2 id="cron-job-modal-title" class="text-sm font-semibold iris-ink">
          {editingJob ? 'Edit Scheduled Job' : 'New Scheduled Job'}
        </h2>
        <button
          type="button"
          aria-label="Close"
          disabled={formSaving}
          class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim disabled:opacity-50"
          onclick={() => (modalOpen = false)}
        >
          ×
        </button>
      </div>

      <form class="space-y-3 text-xs" onsubmit={handleSaveModal}>
        <label class="block space-y-1">
          <span class="text-scaled-[11px] font-medium iris-muted">Target Agent</span>
          <select
            bind:value={formAgentId}
            disabled={editingJob !== null}
            class="iris-input w-full px-2.5 py-2 text-xs disabled:opacity-60"
          >
            {#each hosts as h}
              {@const hAgents = agents.filter((a) => a.hostId === h.id)}
              {#if hAgents.length > 0}
                <optgroup label={h.name}>
                  {#each hAgents as a}
                    <option value={a.id}>{a.name}</option>
                  {/each}
                </optgroup>
              {/if}
            {/each}
          </select>
        </label>

        <label class="block space-y-1">
          <span class="text-scaled-[11px] font-medium iris-muted">Name</span>
          <input
            bind:value={formName}
            type="text"
            placeholder="Daily morning brief"
            class="iris-input w-full px-2.5 py-2 text-xs"
          />
        </label>

        <div class="grid grid-cols-2 gap-2 compact:grid-cols-1">
          <div class="space-y-1" role="group" aria-labelledby="cron-job-when">
            <span id="cron-job-when" class="block text-scaled-[11px] font-medium iris-muted">When</span>
            <div class="flex flex-wrap gap-1.5">
              {#each WHEN_MODES as { mode, label } (mode)}
                <button
                  type="button"
                  aria-pressed={formPick.mode === mode}
                  class="px-2.5 py-1 text-xs compact:py-2 {formPick.mode === mode
                    ? 'iris-control-active'
                    : 'iris-control'}"
                  onclick={() => chooseWhen(mode)}
                >
                  {label}
                </button>
              {/each}
            </div>
          </div>

          <label class="block space-y-1 compact:order-last">
            <span class="text-scaled-[11px] font-medium iris-muted">Timezone (optional)</span>
            <input
              bind:value={formTimezone}
              type="text"
              placeholder={TIMEZONE_HINT}
              class="iris-input w-full px-2.5 py-2 font-mono text-xs"
            />
          </label>

          <div class="col-span-2 flex flex-wrap items-center gap-2 iris-muted compact:col-span-1" data-job-when={formPick.mode}>
            {#if formPick.mode === 'custom'}
              <input
                bind:value={formPick.custom}
                type="text"
                aria-label="Schedule (cron or interval)"
                placeholder="0 9 * * 1-5"
                class="iris-input min-w-0 flex-1 px-2.5 py-2 font-mono text-xs"
              />
              <span class="basis-full text-scaled-[11px] iris-dim">
                {formCustomWords ?? 'Cron code (minute, hour, day, month, weekday), or an interval such as every 30m.'}
              </span>
            {:else}
              {#if formPick.mode === 'hours'}
                <label class="inline-flex items-center gap-2">
                  every
                  <select bind:value={formPick.hours} aria-label="Hours between runs" class="iris-input px-2 py-1.5 text-xs">
                    {#each HOUR_STEPS as hours (hours)}
                      <option value={hours}>{hours === 1 ? 'hour' : `${hours} hours`}</option>
                    {/each}
                  </select>
                </label>
              {:else}
                {#if formPick.mode === 'weekly'}
                  <label class="inline-flex items-center gap-2">
                    on
                    <select bind:value={formPick.day} aria-label="Day of the week" class="iris-input px-2 py-1.5 text-xs">
                      {#each WEEKDAY_OPTIONS as { day, name } (day)}
                        <option value={day}>{name}</option>
                      {/each}
                    </select>
                  </label>
                {/if}
                <label class="inline-flex items-center gap-2">
                  at
                  <input
                    bind:value={formPick.time}
                    type="time"
                    aria-label="Time of day"
                    class="iris-input px-2 py-1.5 text-xs"
                  />
                </label>
              {/if}
              {#if formNextRun}
                <span data-job-next>Next: {formNextRun}</span>
              {/if}
            {/if}
          </div>
        </div>

        <label class="block space-y-1">
          <span class="text-scaled-[11px] font-medium iris-muted">Prompt</span>
          <textarea
            bind:value={formPrompt}
            rows="4"
            placeholder="Instructions the agent will execute on each run…"
            class="iris-input w-full px-2.5 py-2 text-xs leading-relaxed"
          ></textarea>
        </label>

        {#if formError}
          <div class="iris-tint-err rounded-lg px-3 py-2 text-scaled-[11px]">
            {formError}
          </div>
        {/if}

        <div class="flex items-center justify-end gap-2 pt-2" data-dialog-actions>
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs"
            onclick={() => (modalOpen = false)}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={formSaving}
            class="iris-btn-primary px-3.5 py-1.5 text-xs disabled:opacity-50"
          >
            {formSaving ? 'Saving…' : editingJob ? 'Save Changes' : 'Create Job'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}
