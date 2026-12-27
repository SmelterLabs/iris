<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    appendTaskOutputBuffer,
    backgroundTaskApi,
    createTaskOutputBuffer,
    describeUnsupportedSource,
    displayTaskLabel,
    isTaskActive,
    TASK_OUTPUT_POLL_MS,
    TASK_OUTPUT_TAIL_LINES,
    type BackgroundTaskApi,
    type TaskOutputBuffer,
  } from '../backgroundTasks';
  import type { BackgroundTask } from '../types';

  /**
   * The recent output of one background task: the tail of its combined stdout and stderr,
   * read without opening a terminal.
   *
   * Opening the view reads the tail once. While the task is running and the view is on
   * screen it asks every two seconds for what was written since; a finished task is read
   * once more and then left alone. The view follows the end of the output until the user
   * scrolls up, and **Jump to latest** takes them back. **Refresh** reads the tail again.
   */
  interface Props {
    task: BackgroundTask;
    /** Whether the view is on screen; nothing is read while it is not. */
    visible?: boolean;
    api?: BackgroundTaskApi;
    /** The task as the gateway described it with the latest output. */
    onTask?: (task: BackgroundTask) => void;
  }

  let { task, visible = true, api = backgroundTaskApi, onTask }: Props = $props();

  /** Distance from the end, in pixels, within which the view still counts as following. */
  const FOLLOW_SLACK_PX = 24;

  let output = $state.raw<TaskOutputBuffer>(createTaskOutputBuffer());
  let cursor = $state<number | null>(null);
  let earlierCut = $state(false);
  let loading = $state(false);
  let loaded = $state(false);
  let notice = $state<string | null>(null);
  let following = $state(true);
  let scroller = $state<HTMLPreElement | null>(null);

  const running = $derived(isTaskActive(task));
  const label = $derived(displayTaskLabel(task));
  const rawCommand = $derived(task.command.trim());
  const showCommand = $derived(Boolean(rawCommand) && rawCommand !== label);
  const identity = $derived(`${task.agentId}\n${task.hostId}\n${task.id}`);

  let reading = false;
  let generation = 0;

  async function scrollToEnd() {
    await tick();
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }

  /** `fromStart` reads the tail again; otherwise only what followed the last answer. */
  async function read(fromStart: boolean) {
    if (reading && !fromStart) return;
    const mine = fromStart ? ++generation : generation;
    reading = true;
    if (fromStart) loading = true;
    try {
      const since = fromStart ? undefined : (cursor ?? undefined);
      const answer = await api.output(
        task.agentId,
        task.id,
        since === undefined ? { tailLines: TASK_OUTPUT_TAIL_LINES } : { since },
      );
      if (mine !== generation) return;
      if (!answer.supported) {
        notice = describeUnsupportedSource(answer).body;
        return;
      }
      if (!answer.found) {
        // What is already shown stays: it is the last thing known about the task.
        notice = 'The gateway no longer keeps this task. It ended some time ago.';
        return;
      }
      notice = null;
      if (fromStart || answer.reset) {
        output = createTaskOutputBuffer(answer.output);
        earlierCut = answer.truncated;
      } else if (answer.output) {
        // A capped answer holds only the end of what was written since the last read.
        const next = appendTaskOutputBuffer(output, answer.output, { gap: answer.truncated });
        output = next.buffer;
        earlierCut = earlierCut || next.cut;
      }
      cursor = answer.cursor;
      loaded = true;
      if (answer.task) onTask?.(answer.task);
      if (following) void scrollToEnd();
    } catch (err) {
      if (mine === generation) notice = err instanceof Error ? err.message : String(err);
    } finally {
      if (mine === generation) {
        reading = false;
        loading = false;
      }
    }
  }

  function refresh() {
    following = true;
    void read(true);
  }

  function handleScroll() {
    if (!scroller) return;
    following =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= FOLLOW_SLACK_PX;
  }

  function jumpToLatest() {
    following = true;
    void scrollToEnd();
  }

  // A different task: start over.
  $effect(() => {
    void identity;
    untrack(() => {
      output = createTaskOutputBuffer();
      cursor = null;
      earlierCut = false;
      loaded = false;
      notice = null;
      following = true;
      if (visible) void read(true);
    });
  });

  // Shown again after being hidden before anything was read.
  $effect(() => {
    if (visible && !untrack(() => loaded || loading)) untrack(() => void read(true));
  });

  // Sharing space with worker detail can resize the output between reads.
  $effect(() => {
    const element = scroller;
    if (!visible || !element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (following) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  });

  // New output is asked for only while the task runs and the view is on screen.
  $effect(() => {
    if (!visible || !running) return;
    const timer = setInterval(() => void read(false), TASK_OUTPUT_POLL_MS);
    return () => clearInterval(timer);
  });

  // The task ended: one more read for the lines it printed last.
  let wasRunning = false;
  $effect(() => {
    const now = running;
    if (wasRunning && !now && untrack(() => visible && loaded)) untrack(() => void read(false));
    wasRunning = now;
  });
</script>

<div class="iris-task-output" data-task-output={task.id}>
  <div class="iris-task-output-bar">
    <span class="min-w-0 truncate text-scaled-[10.5px] iris-dim">
      {#if earlierCut}
        Latest output · earlier lines are not shown
      {:else}
        Output
      {/if}
    </span>
    <span class="flex shrink-0 items-center gap-1">
      {#if !following}
        <button
          type="button"
          class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px]"
          data-task-output-latest
          onclick={jumpToLatest}
        >
          Jump to latest
        </button>
      {/if}
      <button
        type="button"
        class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
        data-task-output-refresh
        disabled={loading}
        onclick={refresh}
      >
        {loading ? 'Reading…' : 'Refresh'}
      </button>
    </span>
  </div>

  {#if notice}
    <p class="iris-task-output-notice text-scaled-[11px]" role="status" data-task-output-notice>
      {notice}
    </p>
  {/if}

  {#if showCommand}
    <div class="iris-task-output-cmd text-scaled-[10.5px]" title={rawCommand} data-task-output-command>
      {rawCommand}
    </div>
  {/if}

  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <pre
    bind:this={scroller}
    class="iris-task-output-text text-scaled-[11px]"
    tabindex="0"
    aria-label="Output of {label}"
    data-task-output-text
    data-following={following ? 'true' : 'false'}
    onscroll={handleScroll}>{#if output.chunks.length > 0}{#each output.chunks as chunk, i (chunk.id)}<span
      class="iris-task-output-chunk"
      class:iris-task-output-chunk-historical={i < output.chunks.length - 2}
      data-task-output-chunk
    >{chunk.text}</span>{/each}{:else if loaded}<span class="iris-dim">No output yet.</span>{:else if !notice}<span class="iris-dim">Reading output…</span>{/if}</pre>
</div>

<style>
  .iris-task-output {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    margin: 2px 0 4px;
  }
  .iris-task-output-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
    padding: 0 2px;
  }
  .iris-task-output-notice {
    margin: 0;
    padding: 5px 8px;
    border-radius: 8px;
    background: var(--warn-soft);
    color: var(--warn-ink);
    line-height: 1.4;
  }
  .iris-task-output-cmd {
    padding: 0 2px;
    overflow: hidden;
    color: var(--text-dim);
    font-family: var(--font-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
  }
  .iris-task-output-text {
    max-height: clamp(4rem, 100cqh - 7.5rem, 28rem);
    min-height: 3.2rem;
    margin: 0;
    padding: 7px 9px;
    overflow: auto;
    border-radius: 9px;
    background: var(--task-output-well);
    box-shadow: inset 0 0 0 1px var(--task-output-well-edge);
    color: var(--text);
    font-family: var(--font-mono);
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }
  .iris-task-output-text:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: 1px;
  }
  .iris-task-output-chunk {
    display: block;
    contain: layout style;
  }
  .iris-task-output-chunk-historical {
    contain: layout style paint;
    content-visibility: auto;
    contain-intrinsic-block-size: auto 2400px;
  }
</style>
