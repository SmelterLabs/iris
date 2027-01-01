<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { menuTarget, type MenuSource } from '../contextMenu.svelte';
  import { modelTint, modelTintStyle } from '../modelTint';
  import type { SubagentState } from '../subagents';
  import {
    formatSubagentDuration,
    formatSubagentRowLine,
    subagentDisplayState,
    subagentModelName,
    subagentStatusLabel,
    subagentTaskTitle,
    subagentTitle,
  } from '../subagentView';
  import ModelLogo from './ModelLogo.svelte';

  /**
   * One sub-agent as a compact row with no card around it: the model's borderless logo
   * (orbited by its halo while the worker runs) and, beside it, two tight lines: the
   * worker's task with the elapsed time, and under it the model's name together with what
   * the worker is doing, or how it ended and in how many steps. A worker with no known task
   * shows its model name on the first line and the status or activity line alone below. The
   * logo is centred on the two lines, so the row is no taller than its text. The row is a
   * button; `selected` marks the worker being inspected with a wash and a ring in the
   * model's tint.
   *
   * The row keeps no state and starts no timer: the host passes the clock (`nowMs`) and
   * decides what a click does and what a right-click offers (`menu`). Other attributes (a `data-` mark, for example) go on the
   * button.
   */
  interface Props extends Omit<HTMLButtonAttributes, 'type' | 'class' | 'style'> {
    worker: SubagentState;
    selected?: boolean;
    /** The current time, for a running worker's elapsed time. */
    nowMs: number;
    /** What a right-click on the row offers. Absent: no menu of its own. */
    menu?: MenuSource | null;
  }

  let { worker, selected = false, nowMs, menu = null, ...rest }: Props = $props();

  const look = $derived(subagentDisplayState(worker));
  const name = $derived(subagentModelName(worker));
  const task = $derived(subagentTaskTitle(worker));
  const title = $derived(subagentTitle(worker));
  const line = $derived(formatSubagentRowLine(worker));
  const elapsed = $derived(formatSubagentDuration(worker, nowMs));
</script>

<button
  type="button"
  class="iris-subagent-row iris-focus-ring"
  class:iris-subagent-row-selected={selected}
  style={modelTintStyle(modelTint(worker.model, { provider: worker.provider }))}
  aria-pressed={selected}
  aria-label="{name}, {subagentStatusLabel(worker.status)} {elapsed}: {title}"
  title="{title}{line && line !== title ? `\n${line}` : ''}"
  data-subagent-state={look}
  data-inspected={selected ? 'true' : 'false'}
  use:menuTarget={menu}
  {...rest}
>
  <ModelLogo
    model={worker.model}
    provider={worker.provider}
    size={15}
    working={look === 'working'}
    decorative
  />
  <span class="iris-subagent-row-body">
    <span class="iris-subagent-row-top">
      {#if task}
        <span class="iris-subagent-row-name text-scaled-[12px]" data-subagent-task>{task}</span>
      {:else}
        <span class="iris-subagent-row-name text-scaled-[12px]" data-subagent-model>{name}</span>
      {/if}
      <span class="iris-subagent-row-meta">
        <span class="iris-subagent-row-time text-scaled-[10.5px]" data-subagent-elapsed>{elapsed}</span>
        <svg class="iris-subagent-row-arrow" viewBox="0 0 8 12" width="5" height="8" aria-hidden="true">
          <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
    </span>
    <span
      class="iris-subagent-row-line iris-subagent-row-line-{look} text-scaled-[11px]"
      data-subagent-line
    >
      {#if task}
        <span data-subagent-model>{name}</span> · {line}
      {:else}
        {line}
      {/if}
    </span>
  </span>
</button>

<style>
  /* The logo, then the two lines beside it. */
  .iris-subagent-row {
    display: flex;
    align-items: center;
    gap: 5px;
    width: 100%;
    min-width: 0;
    padding: 2px 6px 2px 4px;
    border: 0;
    border-radius: 8px;
    background: var(--subagent-row-wash);
    color: inherit;
    line-height: 1.2;
    font-weight: 400;
    text-align: left;
    cursor: pointer;
    transition:
      background 160ms ease,
      box-shadow 160ms ease;
  }
  .iris-subagent-row:hover {
    background: var(--subagent-row-wash-hover);
  }
  /* The inspected worker: its model's wash, and a ring in its colour. */
  .iris-subagent-row-selected,
  .iris-subagent-row-selected:hover {
    background: var(--model-tint-bg);
    box-shadow: inset 0 0 0 1px var(--model-tint-halo);
  }

  .iris-subagent-row-body {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .iris-subagent-row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    min-width: 0;
  }
  .iris-subagent-row-name {
    min-width: 0;
    overflow: hidden;
    color: var(--ink);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-subagent-row-meta {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    color: var(--text-dim);
  }
  .iris-subagent-row-time {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .iris-subagent-row-arrow {
    flex: none;
    transition: transform 160ms ease;
  }
  .iris-subagent-row-selected .iris-subagent-row-meta {
    color: var(--text-muted);
  }
  .iris-subagent-row-selected .iris-subagent-row-arrow {
    color: var(--model-tint-ink);
    transform: translateX(2px);
  }

  /* Under the name and in line with it: both are in the column beside the logo. */
  .iris-subagent-row-line {
    display: block;
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-subagent-row-line-failed {
    color: var(--err-ink);
  }
  .iris-subagent-row-line-stopped {
    color: var(--warn-ink);
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-subagent-row,
    .iris-subagent-row-arrow {
      transition: none;
    }
    .iris-subagent-row-selected .iris-subagent-row-arrow {
      transform: none;
    }
  }
</style>
