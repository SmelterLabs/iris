<script lang="ts">
  import { isSubagentActive, subagentSessionKey, type SessionSubagentRoster } from '../subagents';
  import type { AnchoredSubagentBatches } from '../subagentView';
  import type { BackgroundTaskApi } from '../backgroundTasks';
  import BackgroundTasksWorkingPane, { type TaskPaneHandle } from './BackgroundTasksWorkingPane.svelte';
  import AgentWorkingPane from './AgentWorkingPane.svelte';

  // The floating lists stay on the chat edge. Worker detail lives in Agents.
  interface Props {
    roster: SessionSubagentRoster | null;
    /** The roster's batches anchored to the chat's turns: the agent pane's runs follow them. */
    anchored?: AnchoredSubagentBatches | null;
    agentId: string;
    sessionId: string;
    /** Open the compare view on a worker's run, that one first; without one, on the current run. */
    onCompare?: (subagentId?: string) => void;
    taskApi?: BackgroundTaskApi;
    turnActive?: boolean;
    updatedAt?: number;
    /** Where the background tasks' count goes in a compact window (the chat header). */
    onTaskHandle?: (handle: TaskPaneHandle | null) => void;
  }

  let {
    roster,
    anchored = null,
    agentId,
    sessionId,
    onCompare,
    taskApi,
    turnActive = false,
    updatedAt,
    onTaskHandle,
  }: Props = $props();

  /** Room the task box needs beside the chat column: its 242px and a small gap. */
  const TASK_BOX_ROOM = 250;

  // An empty column laid out like the transcript's, so the room beside the messages is
  // known at every chat width and with any panel open, without reading the transcript.
  let gutterEl = $state<HTMLElement | null>(null);
  let columnEl = $state<HTMLElement | null>(null);
  let sideRoom = $state<number | null>(null);
  $effect(() => {
    const gutter = gutterEl;
    const column = columnEl;
    if (!gutter || !column || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = gutter.offsetWidth;
      sideRoom = width > 0 ? (width - column.offsetWidth) / 2 : null;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(gutter);
    observer.observe(column);
    return () => observer.disconnect();
  });
</script>

<div
  class="iris-chat-static-gutter pointer-events-none invisible absolute inset-x-0 top-0 h-0"
  aria-hidden="true"
  data-task-room-probe
  bind:this={gutterEl}
>
  <div class="iris-chat-column" bind:this={columnEl}></div>
</div>
<div class="iris-working-stack">
  <AgentWorkingPane
    {roster}
    {anchored}
    {onCompare}
    sessionKey={subagentSessionKey(agentId, sessionId)}
  />
  <BackgroundTasksWorkingPane
    {agentId}
    {sessionId}
    turnActive={turnActive || !!roster?.items.some((worker) => isSubagentActive(worker.status))}
    {updatedAt}
    api={taskApi}
    roomy={sideRoom === null || sideRoom >= TASK_BOX_ROOM}
    onHandle={onTaskHandle}
  />
</div>
