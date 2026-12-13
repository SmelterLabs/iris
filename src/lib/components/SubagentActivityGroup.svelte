<script lang="ts">
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';
  import { compareCounterpart, subagentMenuItems } from '../contextMenus/subagents';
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
    subagentTitle,
  } from '../subagentView';
  import ModelLogo from './ModelLogo.svelte';

  /**
   * The sub-agents a turn delegated to, as a wrapping row of pills in the transcript.
   *
   * Each pill is one worker in its model's tint: the model's logo and name, then what it is
   * doing and for how long while it works, or a completion dot and the time it took once it
   * has returned. A click inspects that worker; a click on the inspected one stops
   * inspecting it. Which worker is inspected is shared state (`subagentInspection`), so
   * every row of pills on screen marks the same one.
   */
  interface Props {
    roster: SessionSubagentRoster;
    /**
     * Called after a click changed the inspected worker, with its id, or null when the
     * click stopped the inspection. The host shows or hides the worker's detail view.
     */
    onInspect: (subagentId: string | null) => void;
    /** Open the 2-up compare view for two of these workers. */
    onCompare?: (leftId?: string, rightId?: string) => void;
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
    onInspect(subagentInspection.toggle(worker.subagentId));
  }

  /**
   * What a right-click on a pill offers (`contextMenus/subagents.ts`). Steering and stopping
   * happen in the worker's detail view: the pill opens it and hands the request over.
   */
  function pillMenu(worker: SubagentState): MenuEntry[] {
    const id = worker.subagentId;
    const ask = (kind: 'steer' | 'stop') => () => {
      subagentInspection.request(id, kind);
      onInspect(id);
    };
    return subagentMenuItems(
      { worker, supported: roster.supported, workerCount: roster.items.length },
      {
        open: () => {
          subagentInspection.select(id);
          onInspect(id);
        },
        steer: ask('steer'),
        stop: ask('stop'),
        compare: onCompare ? () => onCompare(id, compareCounterpart(roster.items, id)) : null,
        copyOutput: () => copyText(worker.summary ?? '').catch(() => {}),
      },
    );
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
          use:menuTarget={{ label: `Sub-agent ${name}`, exclusive: true, items: () => pillMenu(worker) }}
          onclick={() => handleClick(worker)}
        >
          <ModelLogo
            model={worker.model}
            provider={worker.provider}
            size={19}
            working={state === 'working'}
            decorative
          />
          <span class="iris-subagent-pill-name text-scaled-[12.5px]" data-subagent-model>{name}</span>
          {#if active}
            <span class="iris-subagent-pill-verb text-scaled-[11.5px]" data-subagent-verb>· {line}</span>
          {:else}
            <span
              class="iris-subagent-pill-dot iris-subagent-pill-dot-{state}"
              data-subagent-dot={state}
              aria-hidden="true"
            ></span>
            {#if outcome}
              <span class="iris-subagent-pill-outcome iris-subagent-pill-outcome-{state} text-scaled-[11.5px]">
                {outcome}
              </span>
            {/if}
          {/if}
          <span class="iris-subagent-pill-time text-scaled-[11px]" data-subagent-elapsed>{elapsed}</span>
        </button>
      {/each}
      {#if roster.items.length >= 2 && onCompare}
        <button
          type="button"
          class="iris-subagent-compare iris-focus-ring text-scaled-[11.5px]"
          title="Compare two workers side by side"
          data-compare-subagents
          onclick={() => onCompare(roster.items[0]?.subagentId, roster.items[1]?.subagentId)}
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
    gap: 6px;
    min-width: 0;
  }
  .iris-subagent-pill-cluster {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding-left: 2px;
  }

  /* A pill of translucent glass in its model's tint: the chat shows through it. */
  .iris-subagent-pill {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
    max-width: 100%;
    padding: 6px 15px 6px 8px;
    border: 0;
    border-radius: 999px;
    background: var(--model-tint-bg);
    color: var(--model-tint-ink);
    box-shadow:
      inset 0 0 0 1px var(--model-tint-edge),
      inset 0 1px 0 var(--subagent-pill-sheen);
    font-weight: 500;
    line-height: 1.5;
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
      0 8px 20px -10px var(--model-tint-glow);
  }
  /* The inspected worker: a ring in the model's own colour, lifted off the chat. */
  .iris-subagent-pill-inspected,
  .iris-subagent-pill-inspected:hover {
    box-shadow:
      inset 0 0 0 1.5px var(--model-tint-halo),
      0 0 0 3px var(--model-tint-bg),
      0 10px 24px -10px var(--model-tint-glow);
  }

  .iris-subagent-pill-name {
    flex: none;
    white-space: nowrap;
  }
  .iris-subagent-pill-verb {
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
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-dim);
  }
  .iris-subagent-pill-dot-returned {
    background: var(--ok);
    box-shadow: 0 0 8px var(--ok-edge);
  }
  .iris-subagent-pill-dot-failed {
    background: var(--err);
    box-shadow: 0 0 8px var(--err-edge);
  }
  .iris-subagent-pill-dot-stopped {
    background: var(--warn);
    box-shadow: 0 0 8px var(--warn-edge);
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
    padding: 5px 12px;
    border: 0;
    border-radius: 999px;
    background: var(--subagent-pill-quiet);
    color: var(--text-muted);
    font-weight: 500;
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
