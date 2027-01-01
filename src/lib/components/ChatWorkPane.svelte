<script lang="ts" module>
  /** What the chat header of a phone needs to stand in for the handle at the edge. */
  export interface WorkPaneHandle {
    active: number;
    total: number;
    label: string;
    open: boolean;
    toggle: () => void;
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { groupAgentPaneRuns, splitAgentPaneRuns } from '../agentPaneRuns';
  import { isTaskActive, summarizeTasks, taskKey } from '../backgroundTasks';
  import type { ChatTasks } from '../chatTasks.svelte';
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
  import ChatTaskRows from './ChatTaskRows.svelte';
  import ModelLogo from './ModelLogo.svelte';
  import SubagentRow from './SubagentRow.svelte';

  /**
   * The work pane: a floating glass pane at the middle of the chat's right edge with what runs
   * beside the chat on screen: its sub-agents, and under them its background tasks. With only
   * one of the two it is that list under its own heading; with both, each has a heading in one
   * list. With neither it renders nothing.
   *
   * A new run of sub-agents or a new task slides the pane out, and it stays after they end. The
   * button in its header tucks it off the edge, leaving a handle with the count of active work.
   *
   * A click on a worker's row is a click on that worker's pill: it goes through the shared
   * `subagentInspection` state, so the same row again clears, another row swaps, and the
   * inspected worker is marked on every surface. A worker inspected from anywhere else
   * pulls a tucked pane back out.
   *
   * It lists the latest run by default: the workers started from the most recent turn that
   * delegated, with any older run that still has a worker running (`agentPaneRuns.ts`). The
   * header's count and logos describe that set. Finished older runs are behind **Earlier in
   * this chat (N)**, collapsed until asked for or until one of their workers is inspected;
   * opened, each run has its own small header.
   *
   * Mount it inside a positioned element that it may cover (the chat stage), once per chat:
   * its tucked and collapsed states belong to the chat it was mounted for.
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
    /** Open the compare view on a worker's run, that one first; without one, on the current run. */
    onCompare?: (subagentId?: string) => void;
    /** The chat's background tasks (`watchChatTasks`). */
    chatTasks?: ChatTasks | null;
    /** Whether the open pane fits beside the messages without covering any. */
    roomy?: boolean;
    /** Takes over the pane's handle in a compact window; null while there is nothing to show. */
    onHandle?: (handle: WorkPaneHandle | null) => void;
  }

  let {
    roster,
    sessionKey,
    anchored = null,
    onInspect,
    onCompare,
    chatTasks = null,
    roomy = true,
    onHandle,
  }: Props = $props();

  /** The header draws a logo for each of up to this many workers. */
  const MAX_HEADER_LOGOS = 3;

  const uid = $props.id();
  const earlierId = `agent-pane-earlier-${uid}`;

  const items = $derived(roster?.items ?? []);
  // The tucked handle's active count follows every worker of the chat; the header
  // and the list follow the current set.
  const activeCount = $derived(items.filter((item) => isSubagentActive(item.status)).length);
  const tasks = $derived(chatTasks?.tasks ?? []);
  const activeTaskCount = $derived(tasks.filter(isTaskActive).length);
  const activeWork = $derived(activeCount + activeTaskCount);
  const grouped = $derived(groupAgentPaneRuns(items, anchored));
  const latest = $derived(grouped.at(-1));
  const runs = $derived(splitAgentPaneRuns(items, grouped));
  const current = $derived(runs.current);
  const summary = $derived(summarizeAgentPane(current));
  const taskSummary = $derived(summarizeTasks(tasks));
  /** Which of the two lists there is something in. */
  const kind = $derived(items.length === 0 ? 'tasks' : tasks.length === 0 ? 'agents' : 'both');
  const label = $derived(
    kind === 'agents'
      ? `Agent pane: ${summary}`
      : kind === 'tasks'
        ? `Background tasks: ${taskSummary}`
        : `Work in this chat: ${summary}, background tasks ${taskSummary}`,
  );
  // Past that it draws one fewer and counts the rest, so the count line keeps its room.
  const headerLogos = $derived(
    current.length > MAX_HEADER_LOGOS ? current.slice(0, MAX_HEADER_LOGOS - 1) : current,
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

  // What was listed when the user tucked or collapsed the pane: the latest run's workers (not
  // its key, which changes once the delegation is anchored to a transcript turn) and the tasks.
  // A different latest run opens the pane again even while older work goes on.
  const storageKey = untrack(() => sessionKey ? `iris.workPaneDismissed:${sessionKey}` : null);
  function readDismissal(): string[] | null {
    try {
      const value = JSON.parse((storageKey && localStorage.getItem(storageKey)) || 'null');
      return Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  let dismissed = $state.raw(untrack(readDismissal));
  let collapsed = $state.raw<string[] | null>(null);
  const listed = () => [
    ...(latest?.items.map((item) => item.subagentId) ?? []),
    ...tasks.map(taskKey),
  ];
  const stands = (choice: string[] | null) =>
    choice !== null && (!latest || latest.items.some((item) => choice.includes(item.subagentId)));
  // Without room beside the messages the pane waits tucked at the edge, as its count, and
  // comes out only while it is asked for: always on a phone, and elsewhere for tasks alone.
  let pulledOut = $state(false);
  const waits = $derived(viewport.compact || (!roomy && items.length === 0));
  const tucked = $derived(waits ? !pulledOut : stands(dismissed));
  const listOpen = $derived(!stands(collapsed));
  // Opening it over the messages holds only while the room stays small: once there was room,
  // the next lack of it starts from the count again.
  $effect(() => {
    if (!waits) pulledOut = false;
  });

  function setDismissal(ids: string[] | null) {
    dismissed = ids;
    if (!storageKey) return;
    try {
      if (ids) localStorage.setItem(storageKey, JSON.stringify(ids));
      else localStorage.removeItem(storageKey);
    } catch {
      // Keep the choice for this mount when storage is unavailable.
    }
  }

  // Finishing, reordering and aging out are not starts. A new task opens the list even if it
  // overlaps an older one or finished between two reads, but never slides over the messages.
  let knownTasks: string[] = [];
  $effect.pre(() => {
    const keys = tasks.map(taskKey);
    untrack(() => {
      if (keys.some((key) => !knownTasks.includes(key))) collapsed = null;
      knownTasks = keys;
      const covers = !waits && !roomy;
      if (dismissed && !covers && keys.some((key) => !dismissed?.includes(key))) setDismissal(null);
    });
  });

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

  // The clock runs only while a running timer is on screen.
  $effect(() => {
    if (activeWork > 0 && !tucked && listOpen) return holdSecondTick();
  });

  function toggleTuck() {
    if (waits) pulledOut = !pulledOut;
    else setDismissal(tucked ? null : listed());
  }

  const inHeader = $derived(viewport.compact && onHandle !== undefined);
  $effect(() => {
    const total = current.length + tasks.length;
    onHandle?.(
      inHeader && total > 0
        ? { active: activeWork, total, label, open: !tucked, toggle: toggleTuck }
        : null,
    );
  });
  onDestroy(() => onHandle?.(null));

  function handleRow(worker: SubagentState) {
    const id = subagentInspection.toggle(worker.subagentId);
    onInspect?.(id);
  }
</script>

{#snippet workerRow(worker: SubagentState)}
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
          { supported: roster?.supported ?? false, items },
          onInspect,
          onCompare,
        ),
    }}
    onclick={() => handleRow(worker)}
  />
{/snippet}

{#snippet compareButton()}
  {#if items.length >= 2 && onCompare}
    <button
      type="button"
      class="iris-agent-pane-compare iris-focus-ring text-scaled-[10.5px]"
      title="Compare the current run's sub-agents side by side"
      data-agent-pane-compare
      onclick={() => onCompare()}
    >
      Compare
    </button>
  {/if}
{/snippet}

{#snippet logos()}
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

{#snippet sectionHead(heading: string, count: string)}
  <span class="iris-work-section-name">{heading}{#if count}<span class="iris-agent-pane-count">{' '}· {count}</span>{/if}</span>
{/snippet}

{#if items.length > 0 || tasks.length > 0}
  <WorkingPane
    name={kind === 'agents' ? 'agent pane' : kind === 'tasks' ? 'background tasks pane' : 'work pane'}
    {label}
    narrow={kind === 'tasks'}
    {tucked} {listOpen} activeCount={activeWork} {toggleTuck}
    handle={!inHeader}
    heading={kind === 'agents' ? undefined : kind === 'tasks' ? 'Background tasks' : 'Work in this chat'}
    summary={kind === 'agents' ? summary : kind === 'tasks' ? taskSummary : ''}
    toggleList={() => (collapsed = listOpen ? listed() : null)}
    icon={kind === 'agents' ? logos : undefined}
    action={kind === 'agents' ? compareButton : undefined}
  >
    {#snippet children()}
      {#if kind === 'both'}
        <div class="iris-work-section text-scaled-[10.5px]" data-work-section="agents">
          {@render sectionHead('Agents', summary.replace(/ agents? /, ' '))}
          {@render compareButton()}
        </div>
      {/if}
      {#each currentWindow.visible as worker (worker.subagentId)}
        {@render workerRow(worker)}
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
                    {@render workerRow(worker)}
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
      {#if chatTasks && tasks.length > 0}
        {#if kind === 'both'}
          <div class="iris-work-section iris-work-section-next text-scaled-[10.5px]" data-work-section="tasks">
            {@render sectionHead('Background tasks', taskSummary)}
          </div>
        {/if}
        <ChatTaskRows source={chatTasks} />
      {/if}
    {/snippet}
  </WorkingPane>
{/if}

<style>
  /* With both lists in the pane each has a quiet heading; the second starts under a line. */
  .iris-work-section {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    min-height: 22px;
    padding: 1px 2px 1px 6px;
    color: var(--text-muted);
  }
  .iris-work-section-next {
    margin-top: 4px;
    padding-top: 4px;
    border-top: 1px solid var(--glass-hairline);
  }
  .iris-work-section-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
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
