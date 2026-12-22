<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import {
    createJob,
    deleteJob,
    listAllJobs,
    listenCronChanged,
    patchJob,
    pauseJob,
    resumeJob,
    runJobNow,
  } from '../ipc';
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
  }

  let {
    hosts,
    agents,
    railOpen = false,
    onToggleRail = null,
    focusJob = null,
    onFocusJobTaken = null,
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
  let formSchedule = $state('');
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

  function isJobPaused(j: JobRecord): boolean {
    return !j.enabled || (j.state ?? '').toLowerCase() === 'paused';
  }

  function extractScheduleExpr(j: JobRecord): string {
    if (j.schedule && typeof j.schedule === 'object' && 'expr' in j.schedule) {
      const expr = (j.schedule as { expr?: unknown }).expr;
      if (typeof expr === 'string' && expr.trim()) return expr;
    }
    return j.scheduleDisplay ?? '';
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
    return jobs.filter((j) => {
      if (hostFilter && j.hostId !== hostFilter) return false;
      if (agentFilter && j.agentId !== agentFilter) return false;
      if (statusFilter === 'active' && isJobPaused(j)) return false;
      if (statusFilter === 'paused' && !isJobPaused(j)) return false;
      if (q) {
        const hay = [
          j.name ?? '',
          j.prompt ?? '',
          j.agentName,
          j.scheduleDisplay ?? '',
          j.id,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  async function refreshJobs() {
    loading = true;
    feedback = null;
    try {
      const res = await listAllJobs();
      jobs = res.jobs;
      errors = res.errors;
    } catch (err) {
      feedback = { kind: 'err', text: err instanceof Error ? err.message : String(err) };
    } finally {
      loading = false;
    }
  }

  function openCreateModal() {
    editingJob = null;
    formAgentId = agentFilter || agents[0]?.id || '';
    formName = '';
    formSchedule = '0 9 * * *';
    formPrompt = '';
    formTimezone = '';
    formError = null;
    modalOpen = true;
  }

  function openEditModal(job: JobRecord) {
    editingJob = job;
    formAgentId = job.agentId;
    formName = job.name ?? '';
    formSchedule = extractScheduleExpr(job);
    formPrompt = job.prompt ?? '';
    formTimezone = extractTimezone(job);
    formError = null;
    modalOpen = true;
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
    if (!formName.trim() || !formSchedule.trim() || !formPrompt.trim()) {
      formError = 'Name, schedule, and prompt are required.';
      return;
    }
    formSaving = true;
    formError = null;
    try {
      const body: Record<string, unknown> = {
        name: formName.trim(),
        schedule: formSchedule.trim(),
        prompt: formPrompt.trim(),
      };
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
      modalOpen = false;
      await refreshJobs();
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
      await refreshJobs();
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

  onMount(() => {
    void refreshJobs();
    void Promise.resolve(
      listenCronChanged(() => {
        if (cronPushTimer) clearTimeout(cronPushTimer);
        cronPushTimer = setTimeout(() => {
          cronPushTimer = null;
          if (!loading) void refreshJobs();
        }, 250);
      }),
    ).then((unsub) => {
      if (typeof unsub === 'function') unlistenCronChanged = unsub;
    });
  });

  onDestroy(() => {
    unlistenCronChanged?.();
    if (cronPushTimer) clearTimeout(cronPushTimer);
  });
</script>

<svelte:window onkeydown={handleModalKeydown} />

<div class="flex min-h-0 flex-1 flex-col bg-transparent">
  <!-- Header & Filter Strip -->
  <div class="iris-chat-header flex shrink-0 flex-wrap items-center justify-between gap-2 px-5 py-3">
    <div>
      <h1 class="text-sm font-semibold iris-ink">Scheduled Jobs (All Hosts)</h1>
      <p class="text-[11px] iris-dim">
        {filteredJobs.length} of {jobs.length} job{jobs.length === 1 ? '' : 's'} across {hosts.length} host{hosts.length === 1 ? '' : 's'}
      </p>
    </div>

    <div class="flex flex-wrap items-center gap-1.5 text-xs">
      <input
        bind:value={search}
        type="text"
        placeholder="Search jobs…"
        class="iris-input w-44 px-2.5 py-1 text-xs"
      />

      <select
        bind:value={hostFilter}
        onchange={() => {
          if (hostFilter && agentFilter && !agents.some((a) => a.id === agentFilter && a.hostId === hostFilter)) {
            agentFilter = '';
          }
        }}
        class="iris-control px-2 py-1 text-xs"
      >
        <option value="">All hosts</option>
        {#each hosts as h}
          <option value={h.id}>{h.name}</option>
        {/each}
      </select>

      <select
        bind:value={agentFilter}
        class="iris-control px-2 py-1 text-xs"
      >
        <option value="">All agents</option>
        {#each visibleAgents as a}
          <option value={a.id}>{a.name}</option>
        {/each}
      </select>

      <select
        bind:value={statusFilter}
        class="iris-control px-2 py-1 text-xs"
      >
        <option value="all">All states</option>
        <option value="active">Active</option>
        <option value="paused">Paused</option>
      </select>

      <button
        type="button"
        class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
        onclick={() => void refreshJobs()}
        disabled={loading}
      >
        {loading ? '…' : '↻ Refresh'}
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
    <div class="iris-tint-warn px-5 py-1.5 text-[11px]">
      Could not read jobs from {errors.length} agent{errors.length === 1 ? '' : 's'}: {errors.map((e) => e.agentName).join(', ')}
    </div>
  {/if}

  <!-- Job Rows -->
  <div class="flex-1 overflow-y-auto px-5 py-4">
    {#if loading && jobs.length === 0}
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
          {@const paused = isJobPaused(job)}
          {@const isBusy = busyKey === jobKey(job)}
          {@const color = agentColorFor(job.agentId)}
          <div
            class="iris-card iris-card-hover p-3.5 {isBusy ? 'opacity-60' : ''}"
          >
            <!-- In a compact window the job takes the full width and its actions the line below. -->
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1 compact:basis-full">
                <div class="flex flex-wrap items-center gap-2">
                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium {paused
                      ? 'iris-tint-warn'
                      : 'iris-tint-ok'}"
                  >
                    <span
                      class="h-1.5 w-1.5 rounded-full {paused ? 'iris-dot-warn' : 'iris-dot-ok'}"
                    ></span>
                    {paused ? 'Paused' : job.running ? 'Running' : job.state || 'Scheduled'}
                  </span>

                  <span class="text-xs font-semibold iris-ink">
                    {job.name || job.id}
                  </span>

                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style="background-color: {color}24; color: {color}; box-shadow: inset 0 0 0 1px {color}44;"
                  >
                    {job.agentName}
                  </span>

                  <span class="iris-pill px-2 py-0.5 text-[10px] iris-muted">
                    {hostNameFor(job.hostId)}
                  </span>

                  <span class="iris-pill px-2 py-0.5 font-mono text-[10px] iris-text">
                    {job.scheduleDisplay || extractScheduleExpr(job) || '—'}
                  </span>
                  {#if extractTimezone(job)}
                    <span class="iris-pill px-2 py-0.5 font-mono text-[10px] iris-muted">
                      {extractTimezone(job)}
                    </span>
                  {/if}
                </div>

                {#if job.prompt}
                  <p class="mt-1.5 line-clamp-2 text-xs leading-relaxed iris-muted">
                    {job.prompt}
                  </p>
                {/if}

                {#if paused && job.pausedReason}
                  <p class="mt-1 text-[11px]" style="color: var(--warn-ink);">
                    Paused reason: {job.pausedReason}
                  </p>
                {/if}

                <div class="mt-2 flex flex-wrap items-center gap-4 font-mono text-[10.5px] iris-dim">
                  <span>Next: <span class="iris-text">{formatIsoShort(job.nextRunAt)}</span></span>
                  <span>Last: <span class="iris-muted">{formatIsoShort(job.lastRunAt)}</span></span>
                  {#if job.model}
                    <span class="inline-flex min-w-0 items-center gap-1.5">
                      Model:
                      <ModelLabel model={job.model} size="dense" class="font-sans iris-muted" />
                    </span>
                  {/if}
                </div>
              </div>

              <!-- Row Actions -->
              <div class="flex shrink-0 items-center gap-1.5 text-[11px] compact:gap-2 compact:text-xs compact:[&>button]:px-3.5 compact:[&>button]:py-2">
                <button
                  type="button"
                  disabled={isBusy}
                  class="iris-tint-accent rounded-lg px-2.5 py-1 transition hover:opacity-90 disabled:opacity-50"
                  onclick={() =>
                    void runAction(job, 'Triggered run', () => runJobNow(job.agentId, job.id))}
                >
                  ▶ Run Now
                </button>

                {#if paused}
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

                <button
                  type="button"
                  disabled={isBusy}
                  class="iris-control px-2 py-1 disabled:opacity-50"
                  onclick={() => openEditModal(job)}
                >
                  Edit
                </button>

                <button
                  type="button"
                  disabled={isBusy}
                  class="iris-btn-danger px-2 py-1 disabled:opacity-50"
                  onclick={() => void confirmDeleteJob(job)}
                >
                  Delete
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
      <div class="mb-4 flex items-center justify-between">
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
          <span class="text-[11px] font-medium iris-muted">Target Agent</span>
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
          <span class="text-[11px] font-medium iris-muted">Name</span>
          <input
            bind:value={formName}
            type="text"
            placeholder="Daily morning brief"
            class="iris-input w-full px-2.5 py-2 text-xs"
          />
        </label>

        <div class="grid grid-cols-2 gap-2">
          <label class="block space-y-1">
            <span class="text-[11px] font-medium iris-muted">Schedule (cron or interval)</span>
            <input
              bind:value={formSchedule}
              type="text"
              placeholder="0 9 * * 1-5"
              class="iris-input w-full px-2.5 py-2 font-mono text-xs"
            />
          </label>

          <label class="block space-y-1">
            <span class="text-[11px] font-medium iris-muted">Timezone (optional)</span>
            <input
              bind:value={formTimezone}
              type="text"
              placeholder={TIMEZONE_HINT}
              class="iris-input w-full px-2.5 py-2 font-mono text-xs"
            />
          </label>
        </div>

        <label class="block space-y-1">
          <span class="text-[11px] font-medium iris-muted">Prompt</span>
          <textarea
            bind:value={formPrompt}
            rows="4"
            placeholder="Instructions the agent will execute on each run…"
            class="iris-input w-full px-2.5 py-2 text-xs leading-relaxed"
          ></textarea>
        </label>

        {#if formError}
          <div class="iris-tint-err rounded-lg px-3 py-2 text-[11px]">
            {formError}
          </div>
        {/if}

        <div class="flex items-center justify-end gap-2 pt-2">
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
