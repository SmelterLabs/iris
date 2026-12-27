<script lang="ts">
  import { untrack } from 'svelte';
  import { groupAgentPaneRuns, splitAgentPaneRuns } from '../agentPaneRuns';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import {
    INITIAL_VISIBLE_ROWS,
    VISIBLE_ROWS_STEP,
    requiredGroupWindowLimit,
    requiredWindowLimit,
    sliceInitialGroupWindow,
    sliceInitialListWindow,
  } from '../initialListWindow';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, type SessionSubagentRoster, type SubagentState } from '../subagents';
  import {
    subagentDisplayState,
    subagentModelName,
    summarizeAgentPane,
    type AnchoredSubagentBatches,
  } from '../subagentView';
  import WorkingPane from './WorkingPane.svelte';
  import { viewport } from '../compactViewport.svelte';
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
   * pulls a tucked pane back out.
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
   * double-click on the handle returns the pane to fitting its rows.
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
  }

  let { roster, sessionKey, anchored = null, onInspect, onCompare }: Props = $props();

  /** The header draws a logo for each of up to this many workers. */
  const MAX_HEADER_LOGOS = 3;

  const uid = $props.id();
  const earlierId = `agent-pane-earlier-${uid}`;

  const items = $derived(roster?.items ?? []);
  // The tucked handle's active count follows every worker of the chat; the header
  // and the list follow the current set.
  const activeCount = $derived(items.filter((item) => isSubagentActive(item.status)).length);
  const working = $derived(activeCount > 0);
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
  let currentLimit = $state(INITIAL_VISIBLE_ROWS);
  let earlierLimit = $state(INITIAL_VISIBLE_ROWS);

  let lastSessionKey = untrack(() => sessionKey);
  let lastInspectedEarlier: string | null = null;
  $effect.pre(() => {
    if (sessionKey !== lastSessionKey) {
      lastSessionKey = sessionKey;
      currentLimit = INITIAL_VISIBLE_ROWS;
      earlierLimit = INITIAL_VISIBLE_ROWS;
      earlierOpen = false;
      lastInspectedEarlier = null;
    }
  });

  const requiredCurrentLimit = $derived(
    requiredWindowLimit(
      current,
      subagentInspection.inspectedId,
      (worker) => worker.subagentId,
      (worker) => isSubagentActive(worker.status),
    ),
  );
  const requiredEarlierLimit = $derived(
    requiredGroupWindowLimit(
      runs.earlier,
      (run) => run.items,
      subagentInspection.inspectedId,
      (worker) => worker.subagentId,
    ),
  );
  $effect.pre(() => {
    if (requiredCurrentLimit > currentLimit) currentLimit = requiredCurrentLimit;
    if (earlierOpen && requiredEarlierLimit > earlierLimit) earlierLimit = requiredEarlierLimit;
  });
  const effectiveCurrentLimit = $derived(Math.max(currentLimit, requiredCurrentLimit));
  const effectiveEarlierLimit = $derived(Math.max(earlierLimit, requiredEarlierLimit));
  const currentWindow = $derived(
    sliceInitialListWindow(current, effectiveCurrentLimit, (worker) =>
      isSubagentActive(worker.status),
    ),
  );
  const earlierWindow = $derived(
    sliceInitialGroupWindow(
      runs.earlier,
      (run) => run.items,
      runs.earlierCount,
      effectiveEarlierLimit,
    ),
  );

  // A worker of an earlier run being inspected opens the group, so the marked row is in
  // view. Closing the group afterwards is left to the user.
  const inspectedEarlier = $derived(requiredEarlierLimit > 0 ? subagentInspection.inspectedId : null);
  $effect(() => {
    const id = inspectedEarlier;
    if (id && id !== lastInspectedEarlier) earlierOpen = true;
    lastInspectedEarlier = id;
  });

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
  const belongsToLatest = (id: string | null) =>
    id !== null && !!latest?.items.some((item) => item.subagentId === id);
  // A phone has no room for the pane beside the transcript: there it waits tucked at the
  // edge, as its count, and comes out only while it is asked for.
  let pulledOut = $state(false);
  const tucked = $derived(viewport.compact ? !pulledOut : belongsToLatest(dismissed));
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

  // Selecting a worker also reveals its row in the drawer.
  let lastInspected = untrack(() => subagentInspection.inspectedId);
  $effect(() => {
    const id = subagentInspection.inspectedId;
    if (id && id !== lastInspected) {
      collapsed = null;
      setDismissal(null);
      pulledOut = true;
    }
    lastInspected = id;
  });

  // The clock runs only while a running worker's timer is on screen.
  $effect(() => {
    if (working && !tucked && listOpen) return holdSecondTick();
  });

  function toggleTuck() {
    if (viewport.compact) {
      pulledOut = !pulledOut;
      return;
    }
    const opening = tucked;
    setDismissal(opening ? null : latest?.items[0]?.subagentId ?? null);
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
  <WorkingPane
    {tucked} {listOpen} {working} {activeCount} {summary} {toggleTuck}
    toggleList={() => (collapsed = listOpen ? latest?.items[0]?.subagentId ?? null : null)}
  >
    {#snippet icon()}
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
    {/snippet}
    {#snippet action()}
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
    {/snippet}
    {#snippet children()}
      {#each currentWindow.visible as worker (worker.subagentId)}
        {@render workerRow(worker, current)}
      {/each}
      {#if currentWindow.hiddenCount > 0}
        <div class="iris-agent-pane-window" data-agent-pane-current-window>
          <button
            type="button"
            class="iris-agent-pane-window-btn iris-focus-ring text-scaled-[10.5px]"
            data-agent-pane-more-rows
            onclick={() =>
              (currentLimit =
                Math.max(currentLimit, currentWindow.visible.length) + VISIBLE_ROWS_STEP)}
          >
            Show more ({currentWindow.hiddenCount.toLocaleString()} remaining)
          </button>
          <button
            type="button"
            class="iris-agent-pane-window-btn iris-agent-pane-window-all iris-focus-ring text-scaled-[10.5px]"
            data-agent-pane-all-rows
            onclick={() => (currentLimit = Number.POSITIVE_INFINITY)}
          >
            Show all
          </button>
        </div>
      {/if}
      {#if runs.earlier.length > 0}
        <div class="iris-agent-pane-earlier" data-agent-pane-earlier>
          <button
            type="button"
            class="iris-agent-pane-earlier-toggle iris-focus-ring text-scaled-[11px]"
            aria-expanded={earlierOpen}
            aria-controls={earlierId}
            data-agent-pane-earlier-toggle
            onclick={() => {
              earlierOpen = !earlierOpen;
              if (!earlierOpen) earlierLimit = INITIAL_VISIBLE_ROWS;
            }}
          >
            <svg viewBox="0 0 8 12" width="6" height="9" aria-hidden="true">
              <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>Earlier in this chat ({runs.earlierCount})</span>
          </button>
          {#if earlierOpen}
            <div id={earlierId} class="iris-agent-pane-earlier-runs">
              {#each earlierWindow.groups as entry (entry.group.id)}
                {@const run = entry.group}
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
                  {#each entry.visibleItems as worker (worker.subagentId)}
                    {@render workerRow(worker, run.items)}
                  {/each}
                </div>
              {/each}
              {#if earlierWindow.hiddenCount > 0}
                <div class="iris-agent-pane-window" data-agent-pane-earlier-window>
                  <button
                    type="button"
                    class="iris-agent-pane-window-btn iris-focus-ring text-scaled-[10.5px]"
                    data-agent-pane-earlier-more
                    onclick={() =>
                      (earlierLimit =
                        Math.max(earlierLimit, earlierWindow.visibleCount) + VISIBLE_ROWS_STEP)}
                  >
                    Show more ({earlierWindow.hiddenCount.toLocaleString()} remaining)
                  </button>
                  <button
                    type="button"
                    class="iris-agent-pane-window-btn iris-agent-pane-window-all iris-focus-ring text-scaled-[10.5px]"
                    data-agent-pane-earlier-all
                    onclick={() => (earlierLimit = Number.POSITIVE_INFINITY)}
                  >
                    Show all
                  </button>
                </div>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    {/snippet}
  </WorkingPane>
{/if}

<style>
  .iris-agent-pane-window {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 3px 2px 1px;
  }
  .iris-agent-pane-window-btn {
    flex: 1;
    min-width: 0;
    padding: 3px 6px;
    border: 0;
    border-radius: 8px;
    background: var(--subagent-row-wash);
    color: var(--text-muted);
    font-weight: 400;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-agent-pane-window-all {
    flex: none;
  }
  .iris-agent-pane-window-btn:hover {
    background: var(--subagent-row-wash-hover);
    color: var(--ink);
  }
  @media (pointer: coarse) {
    .iris-agent-pane-window-btn {
      min-height: 44px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .iris-agent-pane-window-btn {
      transition: none;
    }
  }
</style>
