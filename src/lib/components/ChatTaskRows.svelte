<script lang="ts">
  import { activeTasks, isTaskActive, taskKey } from '../backgroundTasks';
  import type { ChatTasks } from '../chatTasks.svelte';
  import { railRequests } from '../railRequests.svelte';
  import { secondTick } from '../secondTick.svelte';
  import type { BackgroundTask } from '../types';
  import BackgroundTaskRow from './BackgroundTaskRow.svelte';

  /** The chat's background tasks as single lines, with the finished ones folded while others go on. */
  let { source }: { source: ChatTasks } = $props();
  const uid = $props.id();
  const closedListId = `task-pane-closed-${uid}`;

  const active = $derived(activeTasks(source.tasks));
  const closed = $derived(source.tasks.filter((task) => !isTaskActive(task)));
  let closedOpen = $state(false);
</script>

{#snippet taskItem(task: BackgroundTask)}
  {@const key = taskKey(task)}
  <BackgroundTaskRow
    compact
    stale={source.stale.has(key)}
    {task}
    fetchedAtMs={source.fetchedAtMs}
    nowMs={secondTick.now}
    onToggleOutput={() => railRequests.showTask({ agentId: source.agentId, sessionId: source.sessionId, hostId: task.hostId, key })}
  />
{/snippet}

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
