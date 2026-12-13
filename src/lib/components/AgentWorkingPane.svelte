<script lang="ts">
  import { untrack } from 'svelte';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, type SessionSubagentRoster, type SubagentState } from '../subagents';
  import { subagentDisplayState, subagentModelName, summarizeAgentPane } from '../subagentView';
  import ModelLogo from './ModelLogo.svelte';
  import SubagentRow from './SubagentRow.svelte';

  /**
   * The agent pane: a floating glass pane at the middle of the chat's right edge that lists
   * the sub-agents of the chat on screen.
   *
   * With no sub-agents it renders nothing. When work starts (no worker was active and now
   * one is) it slides out from the right edge by itself. The tick on its left edge tucks it
   * off that edge, leaving only the tick, and pulls it back out; while tucked, the tick
   * shows a pulsing dot for as long as a worker is active.
   *
   * A click on a row is a click on that worker's pill: it goes through the shared
   * `subagentInspection` state, so the same row again clears, another row swaps, and the
   * inspected worker is marked on every surface. A worker inspected from anywhere else
   * pulls a tucked pane back out, unless the stage is too narrow for it (`autoTuck`).
   *
   * The pane is never cut by the stage: its list scrolls once the pane would be taller than
   * the stage, and a pane pulled out where the room beside a docked neighbour (`shift`) is
   * too small for it lies over that neighbour instead of being squeezed into the room.
   *
   * Mount it inside a positioned element that it may cover (the chat stage), once per chat:
   * its tucked and collapsed states belong to the chat it was mounted for. Motion is CSS
   * transitions only and is off under `prefers-reduced-motion`.
   */
  interface Props {
    roster: SessionSubagentRoster | null;
    /**
     * Called after a click changed the inspected worker, with its id, or null when the
     * click stopped the inspection. The stream pane follows the shared state by itself;
     * this is for a host that wants to know.
     */
    onInspect?: (subagentId: string | null) => void;
    /** Open the 2-up compare view for two of these workers. */
    onCompare?: (leftId?: string, rightId?: string) => void;
    /**
     * Pixels the pane stands off the right edge, for a host that puts something of that
     * width there: the pane glides left to stay beside it.
     */
    shift?: number;
    /**
     * The stage is too narrow for the pane to stay out. While set the pane tucks itself,
     * and neither work starting nor a worker being inspected slides it out; the tick still
     * does, and a pane pulled out this way may lie over what `shift` reserves room for.
     * When it is unset again, a pane this tucked comes back out.
     */
    autoTuck?: boolean;
  }

  let { roster, onInspect, onCompare, shift = 0, autoTuck = false }: Props = $props();

  /** The header draws a logo for each of up to this many workers. */
  const MAX_HEADER_LOGOS = 3;

  const uid = $props.id();
  const paneId = `agent-pane-${uid}`;
  const listId = `agent-pane-list-${uid}`;

  const items = $derived(roster?.items ?? []);
  const working = $derived(items.some((item) => isSubagentActive(item.status)));
  const summary = $derived(summarizeAgentPane(items));
  // Past that it draws one fewer and counts the rest, so the count line keeps its room.
  const headerLogos = $derived(
    items.length > MAX_HEADER_LOGOS ? items.slice(0, MAX_HEADER_LOGOS - 1) : items,
  );

  // A chat opened with work in progress shows the pane; one whose workers have all
  // finished starts with only the tick.
  let tucked = $state(untrack(() => !working || autoTuck));
  let listOpen = $state(true);
  /** Whether the pane is tucked because the stage is narrow, not because the user did it. */
  let tuckedByStage = untrack(() => working && autoTuck);

  // Work starting slides the pane out; a pane the user tucked while work was already
  // going on stays tucked.
  let wasWorking = untrack(() => working);
  $effect(() => {
    const now = working;
    if (now && !wasWorking) {
      if (untrack(() => autoTuck)) tuckedByStage = true;
      else tucked = false;
    }
    wasWorking = now;
  });

  let wasAutoTuck = untrack(() => autoTuck);
  $effect(() => {
    const narrow = autoTuck;
    if (narrow === wasAutoTuck) return;
    wasAutoTuck = narrow;
    untrack(() => {
      if (narrow) {
        tuckedByStage = !tucked;
        tucked = true;
      } else if (tuckedByStage) {
        tuckedByStage = false;
        tucked = false;
      }
    });
  });

  // A worker inspected from outside the pane (a pill in the chat) brings the pane, and
  // its list, back into view. On a stage too narrow for the pane it stays where it is:
  // tucked by the stage, or out because the tick pulled it out.
  let lastInspected = untrack(() => subagentInspection.inspectedId);
  $effect(() => {
    const id = subagentInspection.inspectedId;
    if (id && id !== lastInspected) {
      listOpen = true;
      if (!untrack(() => autoTuck)) {
        tucked = false;
        tuckedByStage = false;
      }
    }
    lastInspected = id;
  });

  // The clock runs only while a running worker's timer is on screen.
  $effect(() => {
    if (working && !tucked && listOpen) return holdSecondTick();
  });

  function toggleTuck() {
    tucked = !tucked;
    tuckedByStage = false;
  }

  function handleRow(worker: SubagentState) {
    const id = subagentInspection.toggle(worker.subagentId);
    onInspect?.(id);
  }
</script>

{#if items.length > 0}
  <div
    class="iris-agent-pane-layer"
    class:iris-agent-pane-layer-over={autoTuck && !tucked}
    style="--agent-pane-shift:{Math.max(0, shift)}px"
    data-agent-pane-layer
  >
    <div
      class="iris-agent-pane"
      class:iris-agent-pane-tucked={tucked}
      class:iris-agent-pane-collapsed={!listOpen}
      data-agent-pane
      data-tucked={tucked ? 'true' : 'false'}
    >
      <button
        type="button"
        class="iris-agent-pane-tick iris-float iris-focus-ring"
        aria-label="Agent pane: {summary}"
        aria-expanded={!tucked}
        aria-controls={paneId}
        title={tucked ? 'Show the agent pane' : 'Tuck the agent pane away'}
        data-agent-pane-tick
        onclick={toggleTuck}
      >
        {#if tucked && working}
          <span class="iris-agent-pane-pulse" data-agent-pane-pulse aria-hidden="true"></span>
        {/if}
        <svg class="iris-agent-pane-tick-chevron" viewBox="0 0 8 12" width="7" height="10" aria-hidden="true">
          <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class="iris-agent-pane-tick-bar" aria-hidden="true"></span>
      </button>

      <div class="iris-agent-pane-glow">
        <div
          id={paneId}
          class="iris-agent-pane-island iris-float"
          role="region"
          aria-label="Sub-agents"
          inert={tucked}
          data-agent-pane-island
        >
          <div class="iris-agent-pane-head">
            <span class="iris-agent-pane-logos" data-agent-pane-logos>
              {#each headerLogos as worker (worker.subagentId)}
                <ModelLogo
                  model={worker.model}
                  provider={worker.provider}
                  size={14}
                  working={subagentDisplayState(worker) === 'working'}
                  decorative
                />
              {/each}
              {#if items.length > headerLogos.length}
                <span class="iris-agent-pane-more text-scaled-[10.5px]" data-agent-pane-more>
                  +{items.length - headerLogos.length}
                </span>
              {/if}
            </span>
            <span class="iris-agent-pane-title text-scaled-[11.5px]" title={summary} data-agent-pane-summary>
              {summary}
            </span>
            {#if items.length >= 2 && onCompare}
              <button
                type="button"
                class="iris-agent-pane-compare iris-focus-ring text-scaled-[10.5px]"
                title="Compare two sub-agents side by side"
                data-agent-pane-compare
                onclick={() => onCompare(items[0]?.subagentId, items[1]?.subagentId)}
              >
                Compare
              </button>
            {/if}
            <button
              type="button"
              class="iris-agent-pane-chevron iris-focus-ring"
              aria-label="Sub-agent list"
              aria-expanded={listOpen}
              aria-controls={listId}
              title={`${summary}\n${listOpen ? 'Collapse the list' : 'Expand the list'}`}
              data-agent-pane-collapse
              onclick={() => (listOpen = !listOpen)}
            >
              <svg viewBox="0 0 12 8" width="10" height="7" aria-hidden="true">
                <path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </div>
          {#if listOpen}
            <div id={listId} class="iris-agent-pane-list" data-agent-pane-list>
              {#each items as worker (worker.subagentId)}
                <SubagentRow
                  {worker}
                  selected={subagentInspection.inspectedId === worker.subagentId}
                  nowMs={secondTick.now}
                  data-agent-pane-row={worker.subagentId}
                  menu={{
                    label: `Sub-agent ${subagentModelName(worker)}`,
                    exclusive: true,
                    items: () =>
                      chatSubagentMenu(worker, { supported: roster?.supported ?? false, items }, onInspect, onCompare),
                  }}
                  onclick={() => handleRow(worker)}
                />
              {/each}
            </div>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Covers the stage without taking its clicks, and clips the part of a tucked pane that
     is past its right edge. That edge stands off the stage's by the width the host
     reserves there, so a tucked pane is never drawn over what is docked in that room.
     It is a size container: the pane inside is measured against the stage (`cqh`, and
     the header's `@container` rule), not against the window. */
  .iris-agent-pane-layer {
    --agent-pane-ease: cubic-bezier(0.2, 0.85, 0.25, 1);
    /* The least width the pane is laid out in when it is pulled out on a narrow stage:
       its island, tick and margins. */
    --agent-pane-room: 372px;
    position: absolute;
    inset: 0;
    right: var(--agent-pane-shift, 0px);
    z-index: 30;
    overflow: hidden;
    overflow: clip;
    container-type: size;
    pointer-events: none;
    transition: right 300ms var(--agent-pane-ease);
  }
  /* Pulled out on a stage too narrow for it and its neighbour: the layer keeps the pane's
     room, or the whole stage when that is less, and lies over the neighbour. With enough
     room beside the neighbour this changes nothing. */
  .iris-agent-pane-layer-over {
    right: min(var(--agent-pane-shift, 0px), max(0px, 100% - var(--agent-pane-room)));
    z-index: 36;
  }

  /* Centred on the stage's right edge. One transform carries both the centring and the
     slide (`--agent-pane-x`), so tucking never moves the pane up or down. */
  .iris-agent-pane {
    --agent-pane-tick: 26px;
    --agent-pane-edge: 14px;
    --agent-pane-x: 0px;
    position: absolute;
    top: 50%;
    right: 16px;
    display: flex;
    align-items: center;
    max-width: calc(100% - 24px);
    pointer-events: auto;
    transform: translate(var(--agent-pane-x), -50%);
    transition:
      right 300ms var(--agent-pane-ease),
      transform 300ms var(--agent-pane-ease);
  }
  /* Tucked: everything but the tick is past the edge the pane stands against. */
  .iris-agent-pane-tucked {
    --agent-pane-x: calc(100% - var(--agent-pane-tick));
    right: 0;
  }
  /* A pane that has just appeared comes in from past the right edge, already centred. */
  @starting-style {
    .iris-agent-pane {
      transform: translate(calc(100% + 16px), -50%);
    }
  }

  .iris-agent-pane-tick {
    z-index: 2;
    display: flex;
    flex: none;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    width: var(--agent-pane-tick);
    height: 52px;
    padding: 0;
    border: 0;
    border-radius: 12px 0 0 12px;
    color: var(--text-muted);
    cursor: pointer;
    transition: color 150ms ease;
  }
  /* Beside a pane that is only its header, the tick is no taller than the header. */
  .iris-agent-pane-collapsed .iris-agent-pane-tick {
    height: 34px;
    gap: 2px;
  }
  .iris-agent-pane-collapsed .iris-agent-pane-tick-bar {
    height: 8px;
  }
  .iris-agent-pane-tick:hover {
    color: var(--ink);
  }
  .iris-agent-pane-tick-chevron {
    transition: transform 300ms var(--agent-pane-ease);
  }
  /* Points the way the pane will go: right to tuck it, left to pull it out. */
  .iris-agent-pane-tucked .iris-agent-pane-tick-chevron {
    transform: rotate(180deg);
  }
  .iris-agent-pane-tick-bar {
    width: 3px;
    height: 14px;
    border-radius: 999px;
    background: var(--agent-pane-tick-bar);
    transition:
      background 150ms ease,
      height 150ms ease;
  }
  .iris-agent-pane-tick:hover .iris-agent-pane-tick-bar {
    height: 18px;
    background: var(--accent-ink);
  }
  .iris-agent-pane-collapsed .iris-agent-pane-tick:hover .iris-agent-pane-tick-bar {
    height: 10px;
  }
  .iris-agent-pane-pulse {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 8px var(--accent);
    animation: iris-agent-pane-breathe 1.6s ease-in-out infinite;
  }

  /* The accent light under the pane, on a box of its own so the glass keeps its shadow.
     It is never taller than the stage less a margin above and below: past that the
     island's list gives up the height and scrolls, so no row is cut by the layer. */
  .iris-agent-pane-glow {
    display: flex;
    flex-direction: column;
    min-width: 0;
    max-height: calc(100cqh - 2 * var(--agent-pane-edge));
    border-radius: 18px;
    box-shadow: 0 4px 14px -6px var(--agent-pane-glow);
  }
  .iris-agent-pane-island {
    display: flex;
    flex-direction: column;
    width: 320px;
    max-width: 100%;
    min-height: 0;
    overflow: hidden;
    border-radius: 18px;
    transition: opacity 220ms ease;
  }
  .iris-agent-pane-collapsed .iris-agent-pane-island {
    width: auto;
  }
  .iris-agent-pane-tucked .iris-agent-pane-island {
    opacity: 0.25;
  }

  /* The whole header collapses and expands the list: the chevron button is stretched
     over it, and the Compare pill sits above that. Only the count line gives way when
     the pane is narrow; the logos, Compare and the chevron keep their width. */
  .iris-agent-pane-head {
    position: relative;
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    padding: 6px 10px;
    transition: background 150ms ease;
  }
  .iris-agent-pane-head:hover {
    background: var(--subagent-row-wash-hover);
  }
  .iris-agent-pane-logos {
    display: flex;
    flex: none;
    align-items: center;
    gap: 1px;
  }
  .iris-agent-pane-more {
    padding-left: 2px;
    color: var(--text-dim);
    font-family: var(--font-mono);
  }
  .iris-agent-pane-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--ink);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-agent-pane-compare {
    position: relative;
    z-index: 1;
    flex: none;
    padding: 2px 8px;
    border: 0;
    border-radius: 999px;
    background: var(--subagent-pill-quiet);
    color: var(--text-muted);
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-agent-pane-compare:hover {
    background: var(--subagent-pill-quiet-hover);
    color: var(--ink);
  }
  .iris-agent-pane-chevron {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  .iris-agent-pane-chevron::after {
    content: '';
    position: absolute;
    inset: 0;
  }
  .iris-agent-pane-chevron svg {
    transition: transform 200ms ease;
  }
  .iris-agent-pane-chevron[aria-expanded='true'] svg {
    transform: rotate(180deg);
  }
  /* A stage narrower than the header: the logos go first, so Compare and the chevron
     are never the part that is cut. */
  @container (max-width: 270px) {
    .iris-agent-pane-logos {
      display: none;
    }
  }

  /* Scrolls past eight or so rows, or sooner on a stage too short for them (the cap on
     `.iris-agent-pane-glow`). */
  .iris-agent-pane-list {
    display: flex;
    flex: 0 1 auto;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
    max-height: 360px;
    overflow-y: auto;
    padding: 4px 5px 6px;
    border-top: 1px solid var(--glass-hairline);
  }

  @keyframes iris-agent-pane-breathe {
    0%,
    100% {
      opacity: 0.95;
      transform: scale(1);
    }
    50% {
      opacity: 0.45;
      transform: scale(0.92);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-agent-pane-layer,
    .iris-agent-pane,
    .iris-agent-pane-island,
    .iris-agent-pane-tick-chevron,
    .iris-agent-pane-tick-bar,
    .iris-agent-pane-chevron svg {
      transition: none;
    }
    .iris-agent-pane-pulse {
      animation: none;
    }
  }
</style>
