<script lang="ts">
  import { untrack } from 'svelte';
  import { groupAgentPaneRuns, splitAgentPaneRuns } from '../agentPaneRuns';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, type SessionSubagentRoster, type SubagentState } from '../subagents';
  import {
    subagentDisplayState,
    subagentModelName,
    summarizeAgentPane,
    type AnchoredSubagentBatches,
  } from '../subagentView';
  import ModelLogo from './ModelLogo.svelte';
  import SubagentRow from './SubagentRow.svelte';

  /**
   * The agent pane: a floating glass pane at the middle of the chat's right edge that lists
   * the sub-agents of the chat on screen.
   *
   * With no sub-agents it renders nothing. Each new run slides the pane out
   * and leaves it visible after completion. The tick on its left edge tucks it
   * off that edge, leaving only the tick, and pulls it back out; while tucked, the tick
   * shows a pulsing dot for as long as a worker is active.
   *
   * A click on a row is a click on that worker's pill: it goes through the shared
   * `subagentInspection` state, so the same row again clears, another row swaps, and the
   * inspected worker is marked on every surface. A worker inspected from anywhere else
   * pulls a tucked pane back out, unless the stage is too narrow for it (`autoTuck`).
   *
   * It lists the latest run by default: the workers started from the most recent turn that
   * delegated, with any older run that still has a worker running (`agentPaneRuns.ts`). The
   * header's count and logos describe that set. Finished older runs are behind **Earlier in
   * this chat (N)** at the bottom of the list, collapsed until asked for or until one of
   * their workers is inspected; opened, each run has its own small header.
   *
   * The pane is as tall as its rows and never cut by the stage: its list scrolls once the
   * pane would be taller than the stage. The handle on its bottom edge sets a height by
   * hand (drag, or the arrow keys); that height is kept in `localStorage` until a
   * double-click on the handle returns the pane to fitting its rows. A pane pulled out
   * where the room beside a docked neighbour (`shift`) is too small for it lies over that
   * neighbour instead of being squeezed into the room.
   *
   * Mount it inside a positioned element that it may cover (the chat stage), once per chat:
   * its tucked and collapsed states belong to the chat it was mounted for. Motion is CSS
   * transitions only and is off under `prefers-reduced-motion`.
   */
  interface Props {
    roster: SessionSubagentRoster | null;
    sessionKey?: string;
    /**
     * The roster's batches as the chat anchors them to its turns, for a host that has the
     * transcript: workers anchored to one turn are one run. Absent, a run is one delegation.
     */
    anchored?: AnchoredSubagentBatches | null;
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

  let { roster, sessionKey, anchored = null, onInspect, onCompare, shift = 0, autoTuck = false }: Props = $props();

  /** The header draws a logo for each of up to this many workers. */
  const MAX_HEADER_LOGOS = 3;

  /** Where a height set by hand is kept, with the other small preferences of the webview. */
  const HEIGHT_KEY = 'iris.agentPaneHeight';
  /** The least height the handle sets: the header and about two rows. */
  const MIN_HEIGHT = 120;
  /** One press of an arrow key on the handle. */
  const HEIGHT_STEP = 24;
  /** The margin the pane keeps above and below it on the stage (`--agent-pane-edge`, twice). */
  const STAGE_MARGIN = 28;

  const uid = $props.id();
  const paneId = `agent-pane-${uid}`;
  const listId = `agent-pane-list-${uid}`;
  const earlierId = `agent-pane-earlier-${uid}`;

  const items = $derived(roster?.items ?? []);
  // The pulse on the tick follows every worker of the chat; the header
  // and the list follow the current set.
  const working = $derived(items.some((item) => isSubagentActive(item.status)));
  const grouped = $derived(groupAgentPaneRuns(items, anchored));
  const latest = $derived(grouped.at(-1));
  const runs = $derived(splitAgentPaneRuns(items, grouped));
  const current = $derived(runs.current);
  const summary = $derived(summarizeAgentPane(current));
  // Past that it draws one fewer and counts the rest, so the count line keeps its room.
  const headerLogos = $derived(
    current.length > MAX_HEADER_LOGOS ? current.slice(0, MAX_HEADER_LOGOS - 1) : current,
  );
  // Compare opens on two workers of the current set; a set of one is put beside the most
  // recent earlier worker. Any other pair is chosen in the compare view or from a row's menu.
  const comparePair = $derived(
    current.length >= 2 ? [current[0], current[1]] : [current[0], runs.earlier[0]?.items[0]],
  );

  let earlierOpen = $state(false);
  // A worker of an earlier run being inspected opens the group, so the marked row is in
  // view. Closing the group afterwards is left to the user.
  const inspectedEarlier = $derived.by(() => {
    const id = subagentInspection.inspectedId;
    if (!id) return null;
    return runs.earlier.some((run) => run.items.some((item) => item.subagentId === id)) ? id : null;
  });
  let lastInspectedEarlier: string | null = null;
  $effect(() => {
    const id = inspectedEarlier;
    if (id && id !== lastInspectedEarlier) earlierOpen = true;
    lastInspectedEarlier = id;
  });

  function storedHeight(): number | null {
    try {
      const value = Number.parseFloat(localStorage.getItem(HEIGHT_KEY) ?? '');
      return Number.isFinite(value) && value > 0 ? Math.max(MIN_HEIGHT, Math.round(value)) : null;
    } catch {
      return null;
    }
  }

  function storeHeight(value: number | null) {
    try {
      if (value === null) localStorage.removeItem(HEIGHT_KEY);
      else localStorage.setItem(HEIGHT_KEY, String(value));
    } catch {
      // A webview without storage keeps the height for this chat only.
    }
  }

  let layerEl = $state<HTMLElement | null>(null);
  let glowEl = $state<HTMLElement | null>(null);
  /** The height set by hand, in pixels; null while the pane fits its rows. */
  let userHeight = $state(untrack(storedHeight));
  /** The tallest the stage allows, read when the handle is used; null before that. */
  let ceiling = $state<number | null>(null);
  let drag: { startY: number; startHeight: number } | null = null;

  /**
   * Reads the stage once, at the start of a drag or a key press, never while moving. Returns
   * the height the pane is shown at: a height kept from a taller window is capped by the
   * stage, so resizing starts from what is on screen and not from the stored figure.
   */
  function measure(): number {
    const stage = layerEl?.clientHeight ?? 0;
    ceiling = stage > 0 ? Math.max(MIN_HEIGHT, stage - STAGE_MARGIN) : null;
    return clampHeight(userHeight ?? glowEl?.getBoundingClientRect().height ?? MIN_HEIGHT);
  }

  function clampHeight(value: number): number {
    return Math.round(Math.max(MIN_HEIGHT, Math.min(ceiling ?? Number.POSITIVE_INFINITY, value)));
  }

  function startResize(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    drag = { startY: event.clientY, startHeight: measure() };
    const handle = event.currentTarget as HTMLElement;
    if (event.pointerId !== undefined) handle.setPointerCapture?.(event.pointerId);
  }

  function moveResize(event: PointerEvent) {
    if (!drag) return;
    const delta = event.clientY - drag.startY;
    if (delta === 0 && userHeight === null) return;
    // The pane is centred, so its bottom edge moves half as far as its height changes.
    userHeight = clampHeight(drag.startHeight + 2 * delta);
  }

  function endResize() {
    if (!drag) return;
    drag = null;
    if (userHeight !== null) storeHeight(userHeight);
  }

  function resetHeight() {
    drag = null;
    userHeight = null;
    storeHeight(null);
  }

  function resizeByKey(event: KeyboardEvent) {
    let next: number;
    if (event.key === 'ArrowDown') next = measure() + HEIGHT_STEP;
    else if (event.key === 'ArrowUp') next = measure() - HEIGHT_STEP;
    else if (event.key === 'Home') next = (measure(), MIN_HEIGHT);
    else if (event.key === 'End' && (measure(), ceiling !== null)) next = ceiling!;
    else if (event.key === 'Enter') {
      event.preventDefault();
      resetHeight();
      return;
    } else return;
    event.preventDefault();
    userHeight = clampHeight(next);
    storeHeight(userHeight);
  }

  // Remember a worker, since anchoring the same delegation to a transcript turn
  // can change its run key. A different latest run opens even during overlapping work.
  const storageKey = untrack(() => sessionKey ? `iris.agentPaneDismissed:${sessionKey}` : null);
  function readDismissal() {
    try {
      return storageKey ? localStorage.getItem(storageKey) : null;
    } catch {
      return null;
    }
  }

  let dismissed = $state(untrack(readDismissal));
  let collapsed = $state<string | null>(null);
  let showOverStream = $state(false);
  const belongsToLatest = (id: string | null) =>
    id !== null && latest?.items.some((item) => item.subagentId === id);
  const tucked = $derived(belongsToLatest(dismissed) || (autoTuck && !showOverStream));
  const listOpen = $derived(!belongsToLatest(collapsed));

  function setDismissal(id: string | null) {
    dismissed = id;
    if (!storageKey) return;
    try {
      if (id) localStorage.setItem(storageKey, id);
      else localStorage.removeItem(storageKey);
    } catch {
      // Keep the choice for this mount when storage is unavailable.
    }
  }

  $effect(() => {
    if (!autoTuck) showOverStream = false;
  });

  // A worker inspected from outside the pane (a pill in the chat) brings the pane, and
  // its list, back into view. On a stage too narrow for the pane it stays where it is:
  // tucked by the stage, or out because the tick pulled it out.
  let lastInspected = untrack(() => subagentInspection.inspectedId);
  $effect(() => {
    const id = subagentInspection.inspectedId;
    if (id && id !== lastInspected) {
      collapsed = null;
      if (!untrack(() => autoTuck)) setDismissal(null);
    }
    lastInspected = id;
  });

  // The clock runs only while a running worker's timer is on screen.
  $effect(() => {
    if (working && !tucked && listOpen) return holdSecondTick();
  });

  function toggleTuck() {
    const opening = tucked;
    setDismissal(opening ? null : latest?.items[0]?.subagentId ?? null);
    showOverStream = opening && autoTuck;
  }

  function handleRow(worker: SubagentState) {
    const id = subagentInspection.toggle(worker.subagentId);
    onInspect?.(id);
  }
</script>

<!-- One row. `peers` are the workers its Compare item pairs it with: its own run when that
     holds two, otherwise every worker of the chat. -->
{#snippet workerRow(worker: SubagentState, peers: SubagentState[])}
  <SubagentRow
    {worker}
    selected={subagentInspection.inspectedId === worker.subagentId}
    nowMs={secondTick.now}
    data-agent-pane-row={worker.subagentId}
    menu={{
      label: `Sub-agent ${subagentModelName(worker)}`,
      exclusive: true,
      items: () =>
        chatSubagentMenu(
          worker,
          { supported: roster?.supported ?? false, items: peers.length >= 2 ? peers : items },
          onInspect,
          onCompare,
        ),
    }}
    onclick={() => handleRow(worker)}
  />
{/snippet}

{#if items.length > 0}
  <div
    class="iris-agent-pane-layer"
    class:iris-agent-pane-layer-over={autoTuck && !tucked}
    style="--agent-pane-shift:{Math.max(0, shift)}px"
    data-agent-pane-layer
    bind:this={layerEl}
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

      <div
        class="iris-agent-pane-glow"
        class:iris-agent-pane-sized={listOpen && userHeight !== null}
        style={listOpen && userHeight !== null ? `--agent-pane-height:${userHeight}px` : undefined}
        data-agent-pane-glow
        bind:this={glowEl}
      >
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
              {#if current.length > headerLogos.length}
                <span class="iris-agent-pane-more text-scaled-[10.5px]" data-agent-pane-more>
                  +{current.length - headerLogos.length}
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
                onclick={() => onCompare(comparePair[0]?.subagentId, comparePair[1]?.subagentId)}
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
              onclick={() => (collapsed = listOpen ? latest?.items[0]?.subagentId ?? null : null)}
            >
              <svg viewBox="0 0 12 8" width="10" height="7" aria-hidden="true">
                <path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </button>
          </div>
          {#if listOpen}
            <div id={listId} class="iris-agent-pane-list" data-agent-pane-list>
              {#each current as worker (worker.subagentId)}
                {@render workerRow(worker, current)}
              {/each}
              {#if runs.earlier.length > 0}
                <div class="iris-agent-pane-earlier" data-agent-pane-earlier>
                  <button
                    type="button"
                    class="iris-agent-pane-earlier-toggle iris-focus-ring text-scaled-[11px]"
                    aria-expanded={earlierOpen}
                    aria-controls={earlierId}
                    data-agent-pane-earlier-toggle
                    onclick={() => (earlierOpen = !earlierOpen)}
                  >
                    <svg viewBox="0 0 8 12" width="6" height="9" aria-hidden="true">
                      <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span>Earlier in this chat ({runs.earlierCount})</span>
                  </button>
                  {#if earlierOpen}
                    <div id={earlierId} class="iris-agent-pane-earlier-runs">
                      {#each runs.earlier as run (run.id)}
                        {@const runSummary = summarizeAgentPane(run.items)}
                        <div
                          class="iris-agent-pane-run"
                          role="group"
                          aria-label="Run {run.number}: {runSummary}"
                          data-agent-pane-run={run.id}
                        >
                          <div class="iris-agent-pane-run-head text-scaled-[10.5px]" data-agent-pane-run-head>
                            <span class="iris-agent-pane-run-name">Run {run.number}</span>
                            <span class="iris-agent-pane-run-rule" aria-hidden="true"></span>
                            <span>{runSummary}</span>
                          </div>
                          {#each run.items as worker (worker.subagentId)}
                            {@render workerRow(worker, run.items)}
                          {/each}
                        </div>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
            <div
              class="iris-agent-pane-resize iris-focus-ring"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize the agent pane"
              aria-controls={listId}
              aria-valuemin={MIN_HEIGHT}
              aria-valuemax={Math.max(ceiling ?? 0, userHeight ?? 0, MIN_HEIGHT)}
              aria-valuenow={userHeight ?? MIN_HEIGHT}
              aria-valuetext={userHeight === null ? 'Fits its rows' : `${userHeight} pixels tall`}
              tabindex="0"
              title="Drag to resize. Double-click to fit the rows."
              data-agent-pane-resize
              onpointerdown={startResize}
              onpointermove={moveResize}
              onpointerup={endResize}
              onpointercancel={endResize}
              ondblclick={resetHeight}
              onkeydown={resizeByKey}
            >
              <span class="iris-agent-pane-resize-grip" aria-hidden="true"></span>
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
    position: relative;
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

  /* As tall as its rows. It scrolls only on a stage too short for them (the cap on
     `.iris-agent-pane-glow`) or under a height set from the handle. */
  .iris-agent-pane-list {
    display: flex;
    flex: 0 1 auto;
    flex-direction: column;
    gap: 2px;
    min-height: 0;
    overflow-y: auto;
    padding: 4px 5px 6px;
    border-top: 1px solid var(--glass-hairline);
  }
  /* A height set from the handle. The ceiling on `.iris-agent-pane-glow` still wins, so a
     height kept from a taller window never cuts the pane. */
  .iris-agent-pane-sized {
    height: var(--agent-pane-height);
  }
  .iris-agent-pane-sized .iris-agent-pane-island,
  .iris-agent-pane-sized .iris-agent-pane-list {
    flex: 1 1 auto;
  }
  /* Rows never give up their own height to a short list: the list scrolls instead. */
  .iris-agent-pane-list > :global(*),
  .iris-agent-pane-run > :global(*) {
    flex: none;
  }

  /* Finished older runs, behind one quiet line at the end of the list. */
  .iris-agent-pane-earlier,
  .iris-agent-pane-earlier-runs,
  .iris-agent-pane-run {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .iris-agent-pane-earlier {
    margin-top: 2px;
    padding-top: 3px;
    border-top: 1px solid var(--glass-hairline);
  }
  .iris-agent-pane-earlier-toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 3px 9px 3px 10px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--text-muted);
    font-weight: 500;
    text-align: left;
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-agent-pane-earlier-toggle:hover {
    background: var(--subagent-row-wash-hover);
    color: var(--ink);
  }
  .iris-agent-pane-earlier-toggle svg {
    flex: none;
    transition: transform 200ms ease;
  }
  .iris-agent-pane-earlier-toggle[aria-expanded='true'] svg {
    transform: rotate(90deg);
  }
  /* One run: its number, a rule, and how it ended. */
  .iris-agent-pane-run-head {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 9px 1px 10px;
    color: var(--text-dim);
    white-space: nowrap;
  }
  .iris-agent-pane-run-name {
    font-weight: 600;
    letter-spacing: 0.02em;
  }
  .iris-agent-pane-run-rule {
    flex: 1;
    height: 1px;
    background: var(--glass-hairline);
  }

  /* The handle lies over the list's bottom padding, so it adds no height of its own. */
  .iris-agent-pane-resize {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 7px;
    cursor: ns-resize;
    touch-action: none;
  }
  .iris-agent-pane-resize-grip {
    width: 28px;
    height: 3px;
    border-radius: 999px;
    background: var(--agent-pane-tick-bar);
    opacity: 0;
    transition:
      opacity 150ms ease,
      background 150ms ease;
  }
  .iris-agent-pane-island:hover .iris-agent-pane-resize-grip {
    opacity: 0.55;
  }
  .iris-agent-pane-resize:hover .iris-agent-pane-resize-grip,
  .iris-agent-pane-resize:focus-visible .iris-agent-pane-resize-grip {
    background: var(--accent-ink);
    opacity: 1;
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
    .iris-agent-pane-chevron svg,
    .iris-agent-pane-earlier-toggle,
    .iris-agent-pane-earlier-toggle svg,
    .iris-agent-pane-resize-grip {
      transition: none;
    }
    .iris-agent-pane-pulse {
      animation: none;
    }
  }
</style>
