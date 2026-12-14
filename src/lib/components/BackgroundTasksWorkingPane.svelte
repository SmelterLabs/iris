<script lang="ts">
  import { untrack } from 'svelte';
  import {
    activeTasks, backgroundTaskApi, taskPaneSummary, taskKey, TASK_LIST_POLL_MS,
    type BackgroundTaskApi,
  } from '../backgroundTasks';
  import { taskControls } from '../backgroundTaskControls.svelte';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentSessionKey } from '../subagents';
  import type { BackgroundTask } from '../types';
  import BackgroundTaskOutputView from './BackgroundTaskOutputView.svelte';
  import BackgroundTaskRow from './BackgroundTaskRow.svelte';
  import WorkingPane from './WorkingPane.svelte';

  /** Mounted once per chat by the keyed stage. Never inherits the rail's All profiles scope. */
  interface Props {
    agentId: string;
    sessionId: string;
    turnActive: boolean;
    updatedAt?: number;
    shift: number;
    autoTuck: boolean;
    api?: BackgroundTaskApi;
  }

  let { agentId, sessionId, turnActive, updatedAt, shift, autoTuck, api = backgroundTaskApi }: Props = $props();
  let tasks = $state<BackgroundTask[]>([]);
  let fetchedAtMs = $state(0);
  let openKey = $state<string | null>(null);
  let stale = $state(false);
  const active = $derived(activeTasks(tasks));
  const working = $derived(active.length > 0);
  const summary = $derived(taskPaneSummary(tasks));

  const storageKey = untrack(() => `iris.taskPaneDismissed:${subagentSessionKey(agentId, sessionId)}`);
  function readDismissal(): string[] | null {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      return Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  let dismissed = $state(untrack(readDismissal));
  let collapsed = $state(false);
  let showOverStream = $state(false);
  const tucked = $derived(dismissed !== null || (autoTuck && !showOverStream));

  function remember(keys: string[] | null) {
    dismissed = keys;
    try {
      if (keys) localStorage.setItem(storageKey, JSON.stringify(keys));
      else localStorage.removeItem(storageKey);
    } catch {
      // The choice still lasts for this mount.
    }
  }

  function toggleTuck() {
    const opening = tucked;
    remember(opening ? null : tasks.map(taskKey));
    showOverStream = opening && autoTuck;
  }

  $effect(() => {
    if (!autoTuck) showOverStream = false;
  });

  $effect(() => {
    if (working && !tucked && !collapsed) return holdSecondTick();
  });

  // Serialize reads. A turn ending during a slow request still gets a final read.
  let reading = false;
  let queued = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout>;
  let retries = 0;
  async function refresh() {
    if (disposed || !sessionId) return;
    if (reading) {
      queued = true;
      return;
    }
    clearTimeout(timer);
    reading = true;
    let retry = false;
    let supported = true;
    try {
      const list = await api.list(agentId, { sessionId, includeExited: true });
      if (disposed) return;
      supported = list.supported;
      retry = list.sources.some((source) =>
        source.reason === 'connecting' || source.reason === 'gateway_unavailable',
      );
      if (retry) {
        stale = true;
        return;
      }
      stale = false;
      const previous = new Set(tasks.map(taskKey));
      tasks = list.tasks;
      fetchedAtMs = Date.now();
      if (!tasks.some((task) => taskKey(task) === openKey)) openKey = null;
      // Finishing, reordering and aging out are not starts. A new task opens
      // even if it overlaps an older one or finished between two reads.
      if (tasks.some((task) => !previous.has(taskKey(task)))) collapsed = false;
      if (dismissed && tasks.some((task) => !dismissed?.includes(taskKey(task)))) remember(null);
    } catch {
      stale = true;
      retry = true;
    } finally {
      reading = false;
      if (!disposed) {
        retries = retry ? retries + 1 : 0;
        if (queued) {
          queued = false;
          void refresh();
        } else if ((turnActive && (supported || retry)) || working || (retry && retries <= 3)) {
          timer = setTimeout(refresh, TASK_LIST_POLL_MS);
        }
      }
    }
  }

  $effect(() => {
    // Streaming tokens can change updatedAt many times during one turn.
    if (!turnActive) void updatedAt;
    untrack(() => void refresh());
  });

  $effect(() => {
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  });

  const controls = taskControls(() => api, (next) => {
    tasks = tasks.map((task) => taskKey(task) === taskKey(next) ? next : task);
  }, refresh);
</script>

{#if tasks.length}
  <WorkingPane
    tasks {shift} {autoTuck} {tucked} {working} {summary} {toggleTuck}
    listOpen={!collapsed}
    toggleList={() => (collapsed = !collapsed)}
  >
    {#snippet icon()}
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
        <rect x="1" y="2" width="14" height="12" rx="3" />
        <path d="m4 5 3 3-3 3m4 0h4" stroke-width="1.5" />
      </svg>
      {#if working}<span class="iris-agent-pane-pulse" aria-hidden="true"></span>{/if}
    {/snippet}
    {#snippet children()}
      {#if stale}
        <span class="iris-muted px-2 text-scaled-[11px]">Task status unavailable. Showing last update.</span>
      {/if}
      {#each tasks as task (taskKey(task))}
        {@const key = taskKey(task)}
        <BackgroundTaskRow
          compact {task} {fetchedAtMs}
          nowMs={secondTick.now}
          outputOpen={openKey === key}
          onToggleOutput={() => (openKey = openKey === key ? null : key)}
          busy={controls.busy[key] ?? null}
          error={controls.errors[key] ?? null}
          onControl={(action) => void controls.control(task, action)}
        />
        {#if openKey === key}
          <BackgroundTaskOutputView
            {task} {api} visible={!tucked}
            onTask={(latest) => { if (latest.status !== task.status) void refresh(); }}
          />
        {/if}
      {/each}
    {/snippet}
  </WorkingPane>
{/if}
