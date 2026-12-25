<script lang="ts" module>
  /** What the chat header of a phone needs to stand in for the handle at the edge. */
  export interface TaskPaneHandle {
    active: number;
    total: number;
    summary: string;
    open: boolean;
    toggle: () => void;
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import {
    activeTasks,
    backgroundTaskApi,
    isTaskActive,
    reconcileTaskRows,
    summarizeTasks,
    TASK_LIST_POLL_MS,
    taskKey,
    type BackgroundTaskApi,
  } from '../backgroundTasks';
  import { railRequests } from '../railRequests.svelte';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentSessionKey } from '../subagents';
  import type { BackgroundTask } from '../types';
  import BackgroundTaskRow from './BackgroundTaskRow.svelte';
  import WorkingPane from './WorkingPane.svelte';
  import { viewport } from '../compactViewport.svelte';

  /** Mounted once per chat by the keyed stage. Never inherits the rail's All profiles scope. */
  interface Props {
    agentId: string;
    sessionId: string;
    turnActive: boolean;
    updatedAt?: number;
    api?: BackgroundTaskApi;
    /** Whether the open box fits beside the messages without covering any. */
    roomy?: boolean;
    /** Takes over the pane's handle in a compact window; null while there is nothing to show. */
    onHandle?: (handle: TaskPaneHandle | null) => void;
  }

  let { agentId, sessionId, turnActive, updatedAt, api = backgroundTaskApi, roomy = true, onHandle }: Props = $props();
  const uid = $props.id();
  const closedListId = `task-pane-closed-${uid}`;

  let tasks = $state<BackgroundTask[]>([]);
  let fetchedAtMs = $state(0);
  let stale = $state(new Set<string>());
  const active = $derived(activeTasks(tasks));
  const closed = $derived(tasks.filter((task) => !isTaskActive(task)));
  const working = $derived(active.length > 0);
  const summary = $derived(summarizeTasks(tasks));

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
  let closedOpen = $state(false);
  // Without room beside the messages (always so on a phone) the pane waits tucked at the
  // edge, as its count, and comes out only while it is asked for.
  let pulledOut = $state(false);
  const cramped = $derived(viewport.compact || !roomy);
  const tucked = $derived(cramped ? !pulledOut : dismissed !== null);
  // Opening it over the messages holds only while the room stays small: once there was room,
  // the next lack of it starts from the count again.
  $effect(() => {
    if (!cramped) pulledOut = false;
  });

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
    if (cramped) {
      pulledOut = !pulledOut;
      return;
    }
    const opening = tucked;
    remember(opening ? null : tasks.map(taskKey));
  }

  const inHeader = $derived(viewport.compact && onHandle !== undefined);
  $effect(() => {
    onHandle?.(
      inHeader && tasks.length > 0
        ? { active: active.length, total: tasks.length, summary, open: !tucked, toggle: toggleTuck }
        : null,
    );
  });
  onDestroy(() => onHandle?.(null));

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
      const previous = new Set(tasks.map(taskKey));
      const merged = reconcileTaskRows(tasks, list);
      stale = merged.stale;
      tasks = merged.tasks;
      fetchedAtMs = Date.now();
      // Finishing, reordering and aging out are not starts. A new task opens
      // even if it overlaps an older one or finished between two reads.
      if (tasks.some((task) => !previous.has(taskKey(task)))) collapsed = false;
      if (dismissed && tasks.some((task) => !dismissed?.includes(taskKey(task)))) remember(null);
    } catch {
      stale = new Set(tasks.map(taskKey));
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
</script>

{#snippet taskItem(task: BackgroundTask)}
  {@const key = taskKey(task)}
  <BackgroundTaskRow
    compact
    stale={stale.has(key)}
    {task}
    {fetchedAtMs}
    nowMs={secondTick.now}
    onToggleOutput={() => railRequests.showTask({ agentId, sessionId, hostId: task.hostId, key })}
  />
{/snippet}

{#if tasks.length}
  <WorkingPane
    tasks
    {tucked}
    handle={!inHeader}
    {working}
    activeCount={active.length}
    heading="Background tasks"
    {summary}
    {toggleTuck}
    listOpen={!collapsed}
    toggleList={() => (collapsed = !collapsed)}
  >
    {#snippet children()}
      {#each active as task (taskKey(task))}
        {@render taskItem(task)}
      {/each}

      {#if closed.length > 0}
        {#if active.length > 0}
          <div class="iris-task-pane-closed" data-task-pane-closed>
            <button
              type="button"
              class="iris-task-pane-closed-toggle iris-focus-ring text-scaled-[11px]"
              aria-expanded={closedOpen}
              aria-controls={closedListId}
              data-task-pane-closed-toggle
              onclick={() => (closedOpen = !closedOpen)}
            >
              <svg viewBox="0 0 8 12" width="6" height="9" aria-hidden="true">
                <path d="M1.8 1.5 6.2 6l-4.4 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <span>{closed.length} finished</span>
            </button>
            {#if closedOpen}
              <div id={closedListId} class="iris-task-pane-closed-list" data-task-pane-closed-list>
                {#each closed as task (taskKey(task))}
                  {@render taskItem(task)}
                {/each}
              </div>
            {/if}
          </div>
        {:else}
          {#each closed as task (taskKey(task))}
            {@render taskItem(task)}
          {/each}
        {/if}
      {/if}
    {/snippet}
  </WorkingPane>
{/if}

<style>
  .iris-task-pane-closed,
  .iris-task-pane-closed-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .iris-task-pane-closed {
    margin-top: 2px;
    padding-top: 2px;
    border-top: 1px solid var(--glass-hairline);
  }
  .iris-task-pane-closed-toggle {
    display: flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    height: 22px;
    padding: 0 5px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    text-align: left;
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-task-pane-closed-toggle:hover {
    background: var(--subagent-row-wash-hover);
    color: var(--text);
  }
  .iris-task-pane-closed-toggle svg {
    flex: none;
    transition: transform 180ms ease;
  }
  .iris-task-pane-closed-toggle[aria-expanded='true'] svg {
    transform: rotate(90deg);
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-task-pane-closed-toggle,
    .iris-task-pane-closed-toggle svg {
      transition: none;
    }
  }
</style>
