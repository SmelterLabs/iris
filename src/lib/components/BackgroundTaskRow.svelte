<script lang="ts">
  import {
    describeTaskStatus,
    displayTaskLabel,
    formatTaskElapsed,
    taskElapsedSecs,
  } from '../backgroundTasks';
  import type { BackgroundTask, BackgroundTaskAction } from '../types';

  /**
   * One background task as a compact row: its state and command with the run time, then who
   * owns it (the agent, and the chat that started it as a link) and its latest line of
   * output, and the actions the gateway allows for it.
   *
   * The row keeps no state and starts no timer: the host passes the clock (`nowMs`) and when
   * the task was read (`fetchedAtMs`), and decides what every action does.
   */
  interface Props {
    task: BackgroundTask;
    fetchedAtMs: number;
    nowMs: number;
    /** Drawer summary with a single action to open the rail. */
    compact?: boolean;
    /** Show the owning agent in the All profiles scope. */
    showAgent?: boolean;
    /**
     * How the owning chat is shown: a link with this text, the plain text for the chat that
     * is already open (`current`), or nothing.
     */
    sessionLink?: { text: string; current: boolean } | null;
    onOpenSession?: () => void;
    outputOpen?: boolean;
    onToggleOutput?: () => void;
    /** A retained row awaiting confirmation from the gateway. */
    stale?: boolean;
    busy?: BackgroundTaskAction | null;
    onControl?: (action: BackgroundTaskAction) => void;
    /** Why the last action did not work. */
    error?: string | null;
  }

  let {
    task,
    fetchedAtMs,
    nowMs,
    compact = false,
    showAgent = false,
    sessionLink = null,
    onOpenSession,
    outputOpen = false,
    onToggleOutput,
    stale = false,
    busy = null,
    onControl,
    error = null,
  }: Props = $props();

  const state = $derived(describeTaskStatus(task));
  const label = $derived(displayTaskLabel(task));
  const elapsed = $derived(formatTaskElapsed(taskElapsedSecs(task, fetchedAtMs, nowMs)));
  const agentTitle = $derived(
    `${task.agentName} · ${task.hostName}${task.profile ? ` · profile ${task.profile}` : ''}`,
  );
</script>

<div
  class="iris-task-row"
  class:compact
  class:iris-task-row-open={outputOpen}
  data-background-task={task.id}
  data-task-status={task.status}
>
  <div class="iris-task-row-top">
    <span class="iris-task-dot iris-task-dot-{stale ? 'stale' : state.tone}" aria-hidden="true"></span>
    <button
      type="button"
      class="iris-task-label iris-focus-ring text-scaled-[12px]"
      title={task.command}
      aria-expanded={compact ? undefined : outputOpen}
      aria-label="{label}: {stale ? 'Stale' : state.label}, {elapsed}. {compact ? 'Show output in Agents' : outputOpen ? 'Hide output' : 'Show output'}"
      data-task-toggle-output
      onclick={() => onToggleOutput?.()}
    >
      {label}
    </button>
    <span class="iris-task-time text-scaled-[10.5px]" data-task-elapsed>{elapsed}</span>
    {#if compact}
      <svg class="iris-dim" viewBox="0 0 8 12" width="7" height="10" aria-hidden="true">
        <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" />
      </svg>
    {/if}
  </div>

  <div class="iris-task-meta text-scaled-[10.5px]">
    <span class="iris-task-state iris-task-state-{stale ? 'stale' : state.tone}" data-task-state
      title={stale ? 'Showing last update. Controls resume when the gateway confirms this task.' : undefined}
    >{stale ? 'Stale' : state.label}</span>
    {#if showAgent}
      <span class="iris-task-agent" title={agentTitle} data-task-agent>
        <span class="iris-task-agent-dot" style="background: {task.agentColor}" aria-hidden="true"></span>
        <span class="truncate">{task.agentName}</span>
      </span>
    {/if}
    {#if sessionLink}
      {#if sessionLink.current || !onOpenSession}
        <span class="truncate iris-dim" data-task-session-current>{sessionLink.text}</span>
      {:else}
        <button
          type="button"
          class="iris-task-session iris-focus-ring"
          title="Open the chat that started this task"
          data-task-session
          onclick={() => onOpenSession?.()}
        >
          <span class="truncate">{sessionLink.text}</span>
          <span aria-hidden="true">↗</span>
        </button>
      {/if}
    {/if}
    {#if compact && !outputOpen && task.lastOutputLine.trim()}
      <span class="activity truncate" title={task.lastOutputLine} data-task-last-line>
        {task.lastOutputLine}
      </span>
    {/if}
  </div>

  {#if !compact && task.lastOutputLine && !outputOpen}
    <div class="iris-task-last text-scaled-[10.5px]" title={task.lastOutputLine} data-task-last-line>
      {task.lastOutputLine}
    </div>
  {/if}

  {#if !compact}
    <div class="iris-task-actions">
      <button
        type="button"
        class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px]"
        class:iris-control-active={outputOpen}
        aria-pressed={outputOpen}
        data-task-output-button
        onclick={() => onToggleOutput?.()}
      >
        {outputOpen ? 'Hide output' : 'Output'}
      </button>
      {#if task.canPause}
        <button
          type="button"
          class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
          disabled={stale || busy !== null}
          data-task-pause
          onclick={() => onControl?.('pause')}
        >
          {busy === 'pause' ? 'Pausing…' : 'Pause'}
        </button>
      {/if}
      {#if task.canResume}
        <button
          type="button"
          class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
          disabled={stale || busy !== null}
          data-task-resume
          onclick={() => onControl?.('resume')}
        >
          {busy === 'resume' ? 'Resuming…' : 'Resume'}
        </button>
      {/if}
      {#if task.canStop}
        <button
          type="button"
          class="iris-control iris-task-stop iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
          disabled={stale || busy !== null}
          data-task-stop
          onclick={() => onControl?.('stop')}
        >
          {busy === 'stop' ? 'Stopping…' : 'Stop'}
        </button>
      {/if}
    </div>

  {/if}

  {#if error}
    <p class="iris-task-error text-scaled-[10.5px]" role="alert" data-task-error>{error}</p>
  {/if}
</div>

<style>
  /* Make the whole summary clickable without covering controls or session links. */
  .iris-task-label::after {
    content: '';
    position: absolute;
    inset: 0;
  }
  .iris-task-actions button, .iris-task-session {
    position: relative;
  }
  .compact .iris-task-meta {
    overflow: hidden;
    flex-wrap: nowrap;
  }
  .activity {
    color: var(--text-muted);
    font-family: var(--font-mono);
  }
  .iris-task-row {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding: 4px 6px;
    border-radius: 8px;
    background: var(--subagent-row-wash);
    line-height: 1.2;
    font-weight: 400;
  }
  .iris-task-row.compact {
    padding-block: 2px;
  }
  .iris-task-row-open {
    background: var(--subagent-row-wash-hover);
  }
  .iris-task-row-top {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .iris-task-dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--text-dim);
  }
  .iris-task-dot-running {
    background: var(--ok);
    box-shadow: 0 0 0 3px var(--ok-soft);
  }
  .iris-task-dot-paused {
    background: var(--warn);
  }
  .iris-task-dot-failed {
    background: var(--err);
  }
  .iris-task-label {
    flex: 1;
    min-width: 0;
    padding: 0;
    overflow: hidden;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--ink);
    font-weight: 400;
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }
  .iris-task-time {
    flex: none;
    color: var(--text-dim);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .iris-task-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding-left: 12px;
    color: var(--text-muted);
  }
  .iris-task-state {
    flex: none;
  }
  .iris-task-state-running {
    color: var(--ok-ink);
  }
  .iris-task-state-paused,
  .iris-task-state-stopped {
    color: var(--warn-ink);
  }
  .iris-task-state-failed {
    color: var(--err-ink);
  }
  .iris-task-agent {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    max-width: 45%;
  }
  .iris-task-agent-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 999px;
  }
  .iris-task-session {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: var(--accent-ink);
    cursor: pointer;
  }
  .iris-task-session:hover {
    text-decoration: underline;
  }
  .iris-task-last {
    padding-left: 12px;
    overflow: hidden;
    color: var(--text-dim);
    font-family: var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-task-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 1px 0 0 12px;
  }
  .iris-task-stop:hover:not(:disabled) {
    color: var(--err-ink);
  }
  .iris-task-error {
    margin: 2px 0 0 12px;
    padding: 4px 7px;
    border-radius: 7px;
    background: var(--err-soft);
    color: var(--err-ink);
    line-height: 1.4;
  }
</style>
