<script lang="ts">
  import { menuTarget } from '../contextMenu.svelte';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import { modelTint, modelTintStyle } from '../modelTint';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, type SessionSubagentRoster, type SubagentState } from '../subagents';
  import {
    formatSubagentActivityLine,
    formatSubagentDuration,
    isApprovalBlockedSummary,
    subagentDisplayState,
    subagentModelName,
    subagentStatusLabel,
    subagentTaskTitle,
    subagentTitle,
  } from '../subagentView';
  import ModelLogo from './ModelLogo.svelte';

  /**
   * The sub-agents a turn delegated to, as a wrapping row of pills in the transcript.
   *
   * Each pill is one worker in its model's tint: the model's logo and name, its task when
   * known, then what it is doing and for how long while it works, or a completion dot and
   * the time it took once it has returned. A click inspects that worker; a click on the
   * inspected one stops inspecting it. Which worker is inspected is shared state
   * (`subagentInspection`), so every row of pills on screen marks the same one.
   */
  interface Props {
    roster: SessionSubagentRoster;
    /**
     * Called after a click changed the inspected worker, with its id, or null when the
     * click stopped the inspection. The stream pane follows the shared state by itself;
     * this is for a host that wants to know.
     */
    onInspect?: (subagentId: string | null) => void;
    /** Open the compare view on the run of one of these workers, that one first. */
    onCompare?: (subagentId?: string) => void;
  }

  let { roster, onInspect, onCompare }: Props = $props();

  const hasAnyActive = $derived(roster.items.some((item) => isSubagentActive(item.status)));

  // The clock runs only while a worker shown here is running, and is shared with every
  // other surface that shows a timer.
  $effect(() => {
    if (hasAnyActive) return holdSecondTick();
  });

  /** The few words a finished worker shows when it did not simply return. */
  function outcomeLabel(worker: SubagentState): string | null {
    if (isApprovalBlockedSummary(worker.summary)) return 'Needs approval';
    if (worker.status === 'failed' || worker.status === 'interrupted') {
      return subagentStatusLabel(worker.status);
    }
    return null;
  }

  function handleClick(worker: SubagentState) {
    const id = subagentInspection.toggle(worker.subagentId);
    onInspect?.(id);
  }

</script>

{#if roster.items.length > 0}
  <div class="iris-subagent-pills" role="group" aria-label="Delegated sub-agents" data-subagent-groups>
    <div class="iris-subagent-pill-cluster">
      {#each roster.items as worker (worker.subagentId)}
        {@const state = subagentDisplayState(worker)}
        {@const active = isSubagentActive(worker.status)}
        {@const inspected = subagentInspection.inspectedId === worker.subagentId}
        {@const name = subagentModelName(worker)}
        {@const task = subagentTaskTitle(worker)}
        {@const title = subagentTitle(worker)}
        {@const line = formatSubagentActivityLine(worker)}
        {@const outcome = outcomeLabel(worker)}
        {@const elapsed = formatSubagentDuration(worker, secondTick.now)}
        <button
          type="button"
          class="iris-subagent-pill iris-focus-ring"
          class:iris-subagent-pill-inspected={inspected}
          style={modelTintStyle(modelTint(worker.model, { provider: worker.provider }))}
          aria-pressed={inspected}
          aria-label="{name}, {subagentStatusLabel(worker.status)} {elapsed}: {title}"
          title="{title}{line && line !== title ? `\n${line}` : ''}"
          data-subagent-pill={worker.subagentId}
          data-subagent-state={state}
          data-inspected={inspected ? 'true' : 'false'}
          use:menuTarget={{ label: `Sub-agent ${name}`, exclusive: true, items: () => chatSubagentMenu(worker, roster, onInspect, onCompare) }}
          onclick={() => handleClick(worker)}
        >
          <ModelLogo
            model={worker.model}
            provider={worker.provider}
            size={14}
            working={state === 'working'}
            decorative
          />
          <span class="iris-subagent-pill-name text-scaled-[12px]" data-subagent-model>{name}</span>
          {#if task}
            <span class="iris-subagent-pill-task text-scaled-[11.5px]" data-subagent-task>· {task}</span>
          {/if}
          {#if active}
            <span class="iris-subagent-pill-verb text-scaled-[11px]" data-subagent-verb>· {line}</span>
          {:else}
            <span
              class="iris-subagent-pill-dot iris-subagent-pill-dot-{state}"
              data-subagent-dot={state}
              aria-hidden="true"
            ></span>
            {#if outcome}
              <span class="iris-subagent-pill-outcome iris-subagent-pill-outcome-{state} text-scaled-[11px]">
                {outcome}
              </span>
            {/if}
          {/if}
          <span class="iris-subagent-pill-time text-scaled-[10.5px]" data-subagent-elapsed>{elapsed}</span>
        </button>
      {/each}
      {#if roster.items.length >= 2 && onCompare}
        <button
          type="button"
          class="iris-subagent-compare iris-focus-ring text-scaled-[11px]"
          title="Compare the workers of this run side by side"
          data-compare-subagents
          onclick={() => onCompare(roster.items[0].subagentId)}
        >
          Compare
        </button>
      {/if}
    </div>
    {#if !roster.supported}
      <div class="iris-subagent-pill-note text-scaled-[10.5px] iris-dim" data-subagent-legacy-note>
        Read-only over legacy HTTP API. Switch this host to the native session connection for live
        tails, transcripts, steer, and stop.
      </div>
    {/if}
  </div>
{/if}

<style>
  .iris-subagent-pills {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .iris-subagent-pill-cluster {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
    padding-left: 2px;
  }

  /* A pill of translucent glass in its model's tint: the chat shows through it. It is as
     tall as its logo's halo and no wider than the column: in a narrow one the verb gives
     way first, then the task, then the model's name, and the status and the timer are never
     pushed out. */
  .iris-subagent-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
    padding: 2px 10px 2px 4px;
    border: 0;
    border-radius: 999px;
    background: var(--model-tint-bg);
    color: var(--model-tint-ink);
    box-shadow:
      inset 0 0 0 1px var(--model-tint-edge),
      inset 0 1px 0 var(--subagent-pill-sheen);
    font-weight: 500;
    line-height: 1.25;
    text-align: left;
    cursor: pointer;
    transition:
      transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1),
      box-shadow 160ms ease,
      filter 160ms ease;
  }
  .iris-subagent-pill:hover {
    transform: translateY(-1px);
    filter: brightness(1.1);
    box-shadow:
      inset 0 0 0 1px var(--model-tint-halo),
      0 6px 16px -10px var(--model-tint-glow);
  }
  /* The inspected worker: a ring in the model's own colour, lifted off the chat. */
  .iris-subagent-pill-inspected,
  .iris-subagent-pill-inspected:hover {
    box-shadow:
      inset 0 0 0 1.5px var(--model-tint-halo),
      0 0 0 2px var(--model-tint-bg),
      0 8px 18px -10px var(--model-tint-glow);
  }

  .iris-subagent-pill-name {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-subagent-pill-task {
    flex: 0 20 auto;
    min-width: 0;
    max-width: 240px;
    overflow: hidden;
    color: var(--text-muted);
    font-weight: 400;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-subagent-pill-verb {
    flex: 0 100 auto;
    min-width: 0;
    max-width: 175px;
    overflow: hidden;
    color: var(--text-muted);
    font-weight: 400;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-subagent-pill-time {
    flex: none;
    color: var(--text-dim);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }

  .iris-subagent-pill-dot {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text-dim);
  }
  .iris-subagent-pill-dot-returned {
    background: var(--ok);
    box-shadow: 0 0 6px var(--ok-edge);
  }
  .iris-subagent-pill-dot-failed {
    background: var(--err);
    box-shadow: 0 0 6px var(--err-edge);
  }
  .iris-subagent-pill-dot-stopped {
    background: var(--warn);
    box-shadow: 0 0 6px var(--warn-edge);
  }
  .iris-subagent-pill-outcome {
    flex: none;
    font-weight: 400;
    white-space: nowrap;
  }
  .iris-subagent-pill-outcome-failed {
    color: var(--err-ink);
  }
  .iris-subagent-pill-outcome-stopped {
    color: var(--warn-ink);
  }

  .iris-subagent-compare {
    flex: none;
    padding: 3px 10px;
    border: 0;
    border-radius: 999px;
    background: var(--subagent-pill-quiet);
    color: var(--text-muted);
    font-weight: 500;
    line-height: 1.25;
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-subagent-compare:hover {
    background: var(--subagent-pill-quiet-hover);
    color: var(--ink);
  }
  .iris-subagent-pill-note {
    padding-left: 4px;
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-subagent-pill {
      transition: none;
    }
    .iris-subagent-pill:hover {
      transform: none;
    }
  }
</style>
