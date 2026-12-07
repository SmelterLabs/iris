<script lang="ts">
  import { onMount } from 'svelte';
  import {
    createJob,
    deleteJob,
    listAllJobs,
    patchJob,
    pauseJob,
    resumeJob,
    runJobNow,
  } from '../ipc';
  import type { AgentConfig, AgentFetchError, HostConfig, JobRecord } from '../types';

  interface Props {
    hosts: HostConfig[];
    agents: AgentConfig[];
  }

  let { hosts, agents }: Props = $props();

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
    formTimezone = '';
    formError = null;
    modalOpen = true;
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
      if (formTimezone.trim()) {
        body.timezone = formTimezone.trim();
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

  onMount(() => {
    void refreshJobs();
  });
</script>

<div class="flex min-h-0 flex-1 flex-col bg-zinc-950">
  <!-- Header & Filter Strip -->
  <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-5 py-3">
    <div>
      <h1 class="text-sm font-semibold text-zinc-100">Scheduled Jobs (All Hosts)</h1>
      <p class="text-[11px] text-zinc-500">
        {filteredJobs.length} of {jobs.length} job{jobs.length === 1 ? '' : 's'} across {hosts.length} host{hosts.length === 1 ? '' : 's'}
      </p>
    </div>

    <div class="flex flex-wrap items-center gap-1.5 text-xs">
      <input
        bind:value={search}
        type="text"
        placeholder="Search jobs…"
        class="w-44 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
      />

      <select
        bind:value={hostFilter}
        onchange={() => {
          if (hostFilter && agentFilter && !agents.some((a) => a.id === agentFilter && a.hostId === hostFilter)) {
            agentFilter = '';
          }
        }}
        class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 focus:border-indigo-500 focus:outline-none"
      >
        <option value="">All hosts</option>
        {#each hosts as h}
          <option value={h.id}>{h.name}</option>
        {/each}
      </select>

      <select
        bind:value={agentFilter}
        class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 focus:border-indigo-500 focus:outline-none"
      >
        <option value="">All agents</option>
        {#each visibleAgents as a}
          <option value={a.id}>{a.name}</option>
        {/each}
      </select>

      <select
        bind:value={statusFilter}
        class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 focus:border-indigo-500 focus:outline-none"
      >
        <option value="all">All states</option>
        <option value="active">Active</option>
        <option value="paused">Paused</option>
      </select>

      <button
        type="button"
        class="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
        onclick={() => void refreshJobs()}
        disabled={loading}
      >
        {loading ? '…' : '↻ Refresh'}
      </button>

      <button
        type="button"
        class="rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500"
        onclick={openCreateModal}
      >
        + New Job
      </button>
    </div>
  </div>

  {#if feedback}
    <div
      class="flex items-center justify-between border-b px-5 py-1.5 text-xs {feedback.kind === 'ok'
        ? 'border-emerald-500/30 bg-emerald-950/35 text-emerald-200'
        : 'border-red-500/30 bg-red-950/40 text-red-200'}"
    >
      <span>{feedback.text}</span>
      <button type="button" onclick={() => (feedback = null)}>×</button>
    </div>
  {/if}

  {#if errors.length > 0}
    <div class="border-b border-amber-500/30 bg-amber-950/30 px-5 py-1.5 text-[11px] text-amber-200">
      Could not read jobs from {errors.length} agent{errors.length === 1 ? '' : 's'}: {errors.map((e) => e.agentName).join(', ')}
    </div>
  {/if}

  <!-- Job Rows -->
  <div class="flex-1 overflow-y-auto px-5 py-4">
    {#if loading && jobs.length === 0}
      <div class="space-y-2">
        {#each [1, 2, 3, 4] as _}
          <div class="h-16 animate-pulse rounded-xl bg-zinc-900/70"></div>
        {/each}
      </div>
    {:else if filteredJobs.length === 0}
      <div class="mx-auto mt-12 max-w-md rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-6 text-center text-xs text-zinc-400">
        <p class="font-medium text-zinc-200">No matching scheduled jobs</p>
        <p class="mt-1 text-zinc-500">
          {jobs.length > 0 ? 'Adjust your filters to see other jobs.' : 'Create a new scheduled job for any connected agent.'}
        </p>
      </div>
    {:else}
      <div class="space-y-2">
        {#each filteredJobs as job (jobKey(job))}
          {@const paused = isJobPaused(job)}
          {@const isBusy = busyKey === jobKey(job)}
          {@const color = agentColorFor(job.agentId)}
          <div
            class="rounded-xl border border-zinc-800/80 bg-zinc-900/45 p-3.5 transition hover:border-zinc-700/80 {isBusy
              ? 'opacity-60'
              : ''}"
          >
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium {paused
                      ? 'bg-amber-500/15 text-amber-300'
                      : 'bg-emerald-500/15 text-emerald-300'}"
                  >
                    <span
                      class="h-1.5 w-1.5 rounded-full {paused ? 'bg-amber-400' : 'bg-emerald-400'}"
                    ></span>
                    {paused ? 'Paused' : job.state || 'Scheduled'}
                  </span>

                  <span class="text-xs font-semibold text-zinc-100">
                    {job.name || job.id}
                  </span>

                  <span
                    class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium"
                    style="background-color: {color}22; color: {color};"
                  >
                    {job.agentName}
                  </span>

                  <span class="rounded bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-400">
                    {hostNameFor(job.hostId)}
                  </span>

                  <span class="rounded border border-zinc-800 bg-zinc-950/70 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                    {job.scheduleDisplay || extractScheduleExpr(job) || '—'}
                  </span>
                </div>

                {#if job.prompt}
                  <p class="mt-1.5 line-clamp-2 text-xs leading-relaxed text-zinc-400">
                    {job.prompt}
                  </p>
                {/if}

                {#if paused && job.pausedReason}
                  <p class="mt-1 text-[11px] text-amber-300/80">
                    Paused reason: {job.pausedReason}
                  </p>
                {/if}

                <div class="mt-2 flex flex-wrap items-center gap-4 font-mono text-[10.5px] text-zinc-500">
                  <span>Next: <span class="text-zinc-300">{formatIsoShort(job.nextRunAt)}</span></span>
                  <span>Last: <span class="text-zinc-400">{formatIsoShort(job.lastRunAt)}</span></span>
                  {#if job.model}
                    <span>Model: <span class="text-zinc-400">{job.model}</span></span>
                  {/if}
                </div>
              </div>

              <!-- Row Actions -->
              <div class="flex shrink-0 items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  disabled={isBusy}
                  class="rounded-md border border-indigo-500/40 bg-indigo-950/50 px-2.5 py-1 text-indigo-200 hover:bg-indigo-900/60 disabled:opacity-50"
                  onclick={() =>
                    void runAction(job, 'Triggered run', () => runJobNow(job.agentId, job.id))}
                >
                  ▶ Run Now
                </button>

                {#if paused}
                  <button
                    type="button"
                    disabled={isBusy}
                    class="rounded-md border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1 text-emerald-200 hover:bg-emerald-900/50 disabled:opacity-50"
                    onclick={() =>
                      void runAction(job, 'Resumed', () => resumeJob(job.agentId, job.id))}
                  >
                    Resume
                  </button>
                {:else}
                  <button
                    type="button"
                    disabled={isBusy}
                    class="rounded-md border border-amber-500/40 bg-amber-950/40 px-2.5 py-1 text-amber-200 hover:bg-amber-900/50 disabled:opacity-50"
                    onclick={() =>
                      void runAction(job, 'Paused', () => pauseJob(job.agentId, job.id))}
                  >
                    Pause
                  </button>
                {/if}

                <button
                  type="button"
                  disabled={isBusy}
                  class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                  onclick={() => openEditModal(job)}
                >
                  Edit
                </button>

                <button
                  type="button"
                  disabled={isBusy}
                  class="rounded-md border border-red-500/30 bg-red-950/40 px-2 py-1 text-red-300 hover:bg-red-900/60 disabled:opacity-50"
                  onclick={() => {
                    if (window.confirm(`Delete scheduled job "${job.name ?? job.id}"?`)) {
                      void runAction(job, 'Deleted', () => deleteJob(job.agentId, job.id));
                    }
                  }}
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
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
    onclick={() => (modalOpen = false)}
  >
    <div
      class="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-4 flex items-center justify-between">
        <h2 class="text-sm font-semibold text-zinc-100">
          {editingJob ? 'Edit Scheduled Job' : 'New Scheduled Job'}
        </h2>
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          onclick={() => (modalOpen = false)}
        >
          ×
        </button>
      </div>

      <form class="space-y-3 text-xs" onsubmit={handleSaveModal}>
        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-zinc-400">Target Agent</span>
          <select
            bind:value={formAgentId}
            disabled={editingJob !== null}
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none disabled:opacity-60"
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
          <span class="text-[11px] font-medium text-zinc-400">Name</span>
          <input
            bind:value={formName}
            type="text"
            placeholder="Daily morning brief"
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
          />
        </label>

        <div class="grid grid-cols-2 gap-2">
          <label class="block space-y-1">
            <span class="text-[11px] font-medium text-zinc-400">Schedule (cron or interval)</span>
            <input
              bind:value={formSchedule}
              type="text"
              placeholder="0 9 * * 1-5"
              class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <label class="block space-y-1">
            <span class="text-[11px] font-medium text-zinc-400">Timezone (optional)</span>
            <input
              bind:value={formTimezone}
              type="text"
              placeholder="America/Chicago"
              class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </label>
        </div>

        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-zinc-400">Prompt</span>
          <textarea
            bind:value={formPrompt}
            rows="4"
            placeholder="Instructions the agent will execute on each run…"
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs leading-relaxed text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
          ></textarea>
        </label>

        {#if formError}
          <div class="rounded-md border border-red-500/40 bg-red-950/40 px-3 py-2 text-[11px] text-red-200">
            {formError}
          </div>
        {/if}

        <div class="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            class="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
            onclick={() => (modalOpen = false)}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={formSaving}
            class="rounded-md bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {formSaving ? 'Saving…' : editingJob ? 'Save Changes' : 'Create Job'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}
