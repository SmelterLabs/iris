<script lang="ts">
  import { agentColorStyle } from '../agentColor';
  import {
    describeTaskStatus,
    displayTaskLabel,
    formatTaskElapsed,
    isTaskActive,
    taskElapsedSecs,
  } from '../backgroundTasks';
  import type { BackgroundTask, BackgroundTaskAction } from '../types';

  /**
   * One background task row:
   * - `compact` mode (floating right-edge drawer): a single ~23-24px unbolded line with an
   *   11px status indicator, single-line ellipsized label, and right-aligned tabular mono
   *   elapsed time; transparent at rest, subtle hover wash, dimmed when finished.
   * - full mode (right-rail Agents tab): adds status text, optional agent/chat links,
   *   latest output preview, and gateway controls (Output, Pause/Resume, Stop).
   *
   * The row keeps no state and starts no timer: the host passes the clock (`nowMs`) and when
   * the task was read (`fetchedAtMs`), and decides what every action does.
   */
  interface Props {
    task: BackgroundTask;
    fetchedAtMs: number;
    nowMs: number;
    /** Single-line drawer summary with a single action to open the rail. */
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

  const active = $derived(isTaskActive(task));
  const state = $derived(describeTaskStatus(task));
  const indicatorTone = $derived(stale ? 'stale' : state.tone);
  const label = $derived(displayTaskLabel(task));
  const elapsed = $derived(formatTaskElapsed(taskElapsedSecs(task, fetchedAtMs, nowMs)));
  const rowTitle = $derived(
    compact
      ? [
          task.command,
          stale ? 'Stale — waiting for gateway confirmation' : state.label,
          task.lastOutputLine.trim() || null,
        ]
          .filter(Boolean)
          .join('\n')
      : task.command,
  );
  const agentTitle = $derived(
    `${task.agentName} · ${task.hostName}${task.profile ? ` · profile ${task.profile}` : ''}`,
  );
</script>

<div
  class="iris-task-row"
  class:compact
  class:iris-task-row-closed={!active}
  class:iris-task-row-open={outputOpen}
  data-background-task={task.id}
  data-task-status={task.status}
  data-task-stale={stale ? 'true' : undefined}
  data-task-closed={!active ? 'true' : undefined}
>
  <div class="iris-task-row-top">
    <span
      class="iris-task-indicator iris-task-indicator-{indicatorTone}"
      data-task-indicator={indicatorTone}
      aria-hidden="true"
    >
      {#if indicatorTone === 'running'}
        <svg class="iris-task-spinner" viewBox="0 0 12 12" width="11" height="11" data-task-spinner data-step-motion>
          <circle class="iris-task-spinner-track" cx="6" cy="6" r="4.25" fill="none" stroke-width="1.5" />
          <circle
            class="iris-task-spinner-arc"
            cx="6"
            cy="6"
            r="4.25"
            fill="none"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-dasharray="10 18"
          />
        </svg>
      {:else if indicatorTone === 'paused'}
        <svg viewBox="0 0 11 11" width="11" height="11">
          <rect x="2.4" y="2" width="2.1" height="7" rx="0.6" fill="currentColor" />
          <rect x="6.5" y="2" width="2.1" height="7" rx="0.6" fill="currentColor" />
        </svg>
      {:else if indicatorTone === 'done'}
        <svg viewBox="0 0 11 11" width="11" height="11">
          <path d="M2.2 5.7 4.5 8l4.3-4.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      {:else if indicatorTone === 'failed'}
        <svg viewBox="0 0 11 11" width="11" height="11">
          <path d="M2.8 2.8 8.2 8.2M8.2 2.8 2.8 8.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
      {:else if indicatorTone === 'stopped'}
        <svg viewBox="0 0 11 11" width="11" height="11">
          <rect x="2.75" y="2.75" width="5.5" height="5.5" rx="1.1" fill="currentColor" />
        </svg>
      {:else}
        <svg viewBox="0 0 11 11" width="11" height="11">
          <circle cx="5.5" cy="5.5" r="3.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-dasharray="2 2" />
        </svg>
      {/if}
    </span>
    <button
      type="button"
      class="iris-task-label iris-focus-ring {compact ? 'text-scaled-[11.5px]' : 'text-scaled-[12px]'}"
      title={rowTitle}
      aria-expanded={compact ? undefined : outputOpen}
      aria-label="{label}: {stale ? 'Stale' : state.label}, {elapsed}. {compact ? 'Show output in Agents' : outputOpen ? 'Hide output' : 'Show output'}"
      data-task-toggle-output
      onclick={() => onToggleOutput?.()}
    >
      {label}
    </button>
    <span class="iris-task-time text-scaled-[10.5px]" data-task-elapsed>{elapsed}</span>
  </div>

  {#if !compact}
    <div class="iris-task-meta text-scaled-[10.5px]">
      <span class="iris-task-state iris-task-state-{indicatorTone}" data-task-state
        title={stale ? 'Showing last update. Controls resume when the gateway confirms this task.' : undefined}
      >{stale ? 'Stale' : state.label}</span>
      {#if showAgent}
        <span class="iris-task-agent" title={agentTitle} data-task-agent>
          <span class="iris-task-agent-dot iris-agent-dot" style={agentColorStyle(task.agentColor)} aria-hidden="true"></span>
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
    </div>

    {#if task.lastOutputLine && !outputOpen}
      <div class="iris-task-last text-scaled-[10.5px]" title={task.lastOutputLine} data-task-last-line>
        {task.lastOutputLine}
      </div>
    {/if}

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
    transition: background 150ms ease;
  }
  .iris-task-row.compact {
    justify-content: center;
    min-height: 23px;
    padding-block: 2px;
    padding-inline: 5px;
    border-radius: 6px;
    background: transparent;
  }
  .iris-task-row.compact:hover {
    background: var(--subagent-row-wash-hover);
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
  .iris-task-indicator {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 11px;
    height: 11px;
    color: var(--text-dim);
  }
  .iris-task-indicator-paused {
    color: var(--warn);
  }
  .iris-task-indicator-failed {
    color: var(--err);
  }
  .iris-task-indicator-done,
  .iris-task-indicator-stopped,
  .iris-task-indicator-stale {
    color: var(--text-dim);
    opacity: 0.8;
  }
  .iris-task-spinner {
    overflow: visible;
  }
  .iris-task-spinner-track {
    stroke: var(--working-spinner-track);
  }
  .iris-task-spinner-arc {
    stroke: var(--working-spinner);
    transform-origin: center;
    animation: iris-task-spin 0.9s linear infinite;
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
    transition:
      color 150ms ease,
      opacity 150ms ease;
  }
  .iris-task-row.compact .iris-task-label {
    color: var(--text);
  }
  .iris-task-row.compact:hover .iris-task-label {
    color: var(--ink);
  }
  .iris-task-row.compact.iris-task-row-closed .iris-task-label {
    color: var(--text-dim);
    opacity: 0.82;
  }
  .iris-task-row.compact.iris-task-row-closed .iris-task-time {
    opacity: 0.72;
  }
  .iris-task-row.compact.iris-task-row-closed:hover .iris-task-label {
    color: var(--text);
    opacity: 1;
  }
  .iris-task-row.compact.iris-task-row-closed:hover .iris-task-time {
    opacity: 1;
  }
  .iris-task-time {
    flex: none;
    color: var(--text-dim);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    transition: opacity 150ms ease;
  }
  .iris-task-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    padding-left: 16px;
    color: var(--text-muted);
  }
  .iris-task-state {
    flex: none;
  }
  .iris-task-state-running {
    color: var(--info-ink);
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
    padding-left: 16px;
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
    padding: 1px 0 0 16px;
  }
  .iris-task-stop:hover:not(:disabled) {
    color: var(--err-ink);
  }
  .iris-task-error {
    margin: 2px 0 0 16px;
    padding: 4px 7px;
    border-radius: 7px;
    background: var(--err-soft);
    color: var(--err-ink);
    line-height: 1.4;
  }

  @keyframes iris-task-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-task-row,
    .iris-task-label,
    .iris-task-time {
      transition: none;
    }
    .iris-task-spinner-arc {
      animation: none;
    }
  }
</style>
