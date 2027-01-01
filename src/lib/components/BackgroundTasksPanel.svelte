<script lang="ts" module>
  import type { BackgroundTaskScope } from '../backgroundTasks';

  /** The scope last chosen, kept while the app runs so the rail reopens on it. */
  let rememberedScope: BackgroundTaskScope = 'chat';

  /** Test hook: forget the remembered scope. */
  export function _resetBackgroundTaskScopeForTest() {
    rememberedScope = 'chat';
  }
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    INITIAL_VISIBLE_ROWS,
    VISIBLE_ROWS_STEP,
    requiredWindowLimit,
    sliceInitialListWindow,
  } from '../initialListWindow';
  import { railRequests } from '../railRequests.svelte';
  import {
    activeTasks,
    reconcileTaskRows,
    backgroundTaskApi,
    describeUnsupportedSource,
    isTaskActive,
    lastingUnsupportedSources,
    summarizeTasks,
    TASK_LIST_POLL_MS,
    taskKey,
    type BackgroundTaskApi,
  } from '../backgroundTasks';
  import { taskControls } from '../backgroundTaskControls.svelte';
  import type { RightRailContext } from '../rightRailTabs';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import type { BackgroundTask, BackgroundTaskList } from '../types';
  import BackgroundTaskOutputView from './BackgroundTaskOutputView.svelte';
  import BackgroundTaskRow from './BackgroundTaskRow.svelte';

  /**
   * The background tasks section of the rail's Agents tab: the long-running commands agents
   * started in the background, for the open chat or for every agent, with their output and
   * the Pause, Resume and Stop controls.
   *
   * The list is read when the section comes on screen, when the scope or the chat changes,
   * when the window regains focus and on Refresh. It is read again every few seconds only
   * while visible during a turn, while a task is active or while a gateway connects.
   * Only active task rows need the one-second clock for their run times.
   */
  interface Props {
    /** Whether the section is on screen. */
    active: boolean;
    context: RightRailContext;
    api?: BackgroundTaskApi;
  }

  let { active, context, api = backgroundTaskApi }: Props = $props();

  const session = $derived(context.session);
  let chosenScope = $state<BackgroundTaskScope>(rememberedScope);
  /** Without an open chat there is only the list of every agent. */
  const scope = $derived<BackgroundTaskScope>(session ? chosenScope : 'all');

  let list = $state<BackgroundTaskList | null>(null);
  let fetchedAtMs = $state(Date.now());
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let scroller = $state<HTMLDivElement>();
  let requestedKey = $state<string | null>(null);
  let openKey = $state<string | null>(null);
  let showFinished = $state(false);
  let finishedLimit = $state(INITIAL_VISIBLE_ROWS);
  let stale = $state(new Set<string>());
  const controls = taskControls(
    () => api, replaceTask, () => void reload(true), () => tasks, () => stale,
  );

  const tasks = $derived(list?.tasks ?? []);
  const going = $derived(activeTasks(tasks));
  // Let an open output view receive its final lines before folding the finished task.
  let keepOpen = $state<string | null>(null);
  const visibleRows = $derived(tasks.filter((task) => isTaskActive(task) || taskKey(task) === keepOpen));
  const finished = $derived(tasks.filter((task) => !isTaskActive(task) && taskKey(task) !== keepOpen));
  const requiredFinishedLimit = $derived(requiredWindowLimit(finished, openKey, taskKey));
  $effect.pre(() => {
    if (showFinished && requiredFinishedLimit > finishedLimit) finishedLimit = requiredFinishedLimit;
  });
  const effectiveFinishedLimit = $derived(Math.max(finishedLimit, requiredFinishedLimit));
  const finishedWindow = $derived(sliceInitialListWindow(finished, effectiveFinishedLimit));

  // Move just the task list, leaving the worker stream and its scroll position alone.
  async function reveal(task: BackgroundTask, fromDrawer: boolean) {
    const key = taskKey(task);
    openKey = key;
    keepOpen = isTaskActive(task) ? key : null;
    if (!keepOpen) {
      showFinished = true;
      const needed = requiredWindowLimit(finished, key, taskKey);
      if (needed > finishedLimit) finishedLimit = needed;
    }
    await tick();
    if (!active || !scroller || openKey !== key) return;
    const row = scroller.querySelector<HTMLElement>('.iris-task-row-open');
    if (!row) return;
    if (fromDrawer) {
      row.querySelector<HTMLButtonElement>('[data-task-toggle-output]')?.focus({ preventScroll: true });
    }
    alignRow(scroller, row);
  }

  function alignRow(list: HTMLElement, row: HTMLElement) {
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 6;
  }

  // A smaller window or opening worker detail can shorten this list. Keep a
  // previously visible selection in reach, without following it on every poll.
  $effect(() => {
    const list = scroller;
    if (!active || !openKey || !list || typeof ResizeObserver === 'undefined') return;
    let height = list.clientHeight;
    const observer = new ResizeObserver(() => {
      const row = list.querySelector<HTMLElement>('.iris-task-row-open');
      if (row && list.clientHeight < height) {
        const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
        if (top >= 0 && top < height && top + row.offsetHeight + 80 > list.clientHeight) {
          alignRow(list, row);
        }
      }
      height = list.clientHeight;
    });
    observer.observe(list);
    return () => observer.disconnect();
  });

  function revealRequested() {
    if (!requestedKey) return;
    const task = tasks.find((item) => taskKey(item) === requestedKey);
    if (task) {
      requestedKey = null;
      void reveal(task, true);
    }
  }

  function toggleOutput(task: BackgroundTask) {
    const key = taskKey(task);
    requestedKey = null;
    if (key === openKey) openKey = keepOpen = null;
    else void reveal(task, false);
  }

  const summary = $derived(summarizeTasks(tasks));
  const connecting = $derived(
    (list?.sources ?? []).some((source) => !source.supported && source.reason === 'connecting'),
  );
  const notListed = $derived(scope === 'all' && list?.supported ? lastingUnsupportedSources(list) : []);
  const fallback = $derived.by(() => {
    if (!list || list.supported || tasks.length) return null;
    const source = lastingUnsupportedSources(list)[0] ?? list.sources[0];
    if (source) return describeUnsupportedSource(source);
    return {
      title: 'Background tasks are not available',
      body: 'No connected agent can list its background tasks.',
    };
  });

  let generation = 0;
  let reading = false;
  let queued = false;

  /** Read the list again. `quiet` keeps the Refresh button as it is (the periodic read). */
  export async function reload(quiet = false) {
    if (reading) {
      queued = true;
      return;
    }
    reading = true;
    const mine = ++generation;
    const requestedAtStart = requestedKey;
    const current = session;
    const which = scope;
    if (!quiet) loading = true;
    try {
      const answer =
        which === 'chat' && current
          ? await api.list(current.agentId, { sessionId: current.id, includeExited: true })
          : await api.listAll({ includeExited: true });
      if (mine !== generation) return;
      const merged = reconcileTaskRows(tasks, answer);
      stale = merged.stale;
      list = { ...answer, tasks: merged.tasks };
      fetchedAtMs = Date.now();
      loadError = null;
      if (openKey && !merged.tasks.some((task) => taskKey(task) === openKey)) openKey = keepOpen = null;
      revealRequested();
      // A task may have started after this read began. Give a newer request
      // one fresh read before treating a complete list as authoritative.
      if (requestedKey && requestedKey !== requestedAtStart) queued = true;
      else if (answer.supported && !answer.truncated && answer.sources.every((source) => source.supported)) {
        requestedKey = null;
      }
    } catch (err) {
      if (mine !== generation) return;
      stale = new Set(tasks.map(taskKey));
      revealRequested();
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      if (mine === generation) {
        reading = loading = false;
        if (queued) {
          queued = false;
          void reload(true);
        }
      }
    }
  }

  function chooseScope(next: BackgroundTaskScope) {
    if (!session || next === chosenScope) return;
    chosenScope = next;
    rememberedScope = next;
  }

  // Refreshes replace the session object even when its identity is unchanged.
  const identity = $derived(JSON.stringify([scope, session?.hostId, session?.agentId, session?.id]));
  const activity = $derived(session?.status);
  const updated = $derived(session?.updatedAt);
  $effect.pre(() => {
    void identity;
    untrack(() => {
      list = null;
      requestedKey = openKey = keepOpen = loadError = null;
      stale = new Set();
      finishedLimit = INITIAL_VISIBLE_ROWS;
      showFinished = loading = reading = queued = false;
    });
    return () => {
      generation++;
      controls.reset();
    };
  });

  $effect(() => {
    if (!active) return;
    void identity;
    if (activity !== 'running') void updated;
    untrack(() => void reload(list !== null));
  });

  // The first read may still be pending when the rail is opened by the drawer.
  $effect(() => {
    if (!active) {
      requestedKey = null;
      return;
    }
    const request = railRequests.task;
    if (!request) return;
    railRequests.clearTask();
    if (session?.id !== request.sessionId || session.agentId !== request.agentId ||
        session.hostId !== request.hostId) return;
    untrack(() => {
      requestedKey = request.key;
      if (openKey !== requestedKey) openKey = keepOpen = null;
      // A hidden tab may still have an older running copy of a now finished task.
      if (reading) return;
      revealRequested();
      if (requestedKey) void reload(true);
    });
  });

  // A turn can launch its first command after the initial empty read.
  const watching = $derived(active && (activity === 'running' || going.length > 0 || connecting));

  $effect(() => {
    if (!watching) return;
    const timer = setInterval(() => { if (!reading) void reload(true); }, TASK_LIST_POLL_MS);
    return () => clearInterval(timer);
  });

  $effect(() => {
    if (active && going.length > 0) return holdSecondTick();
  });

  $effect(() => {
    if (!active) return;
    const onFocus = () => void reload(true);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  });

  function replaceTask(next: BackgroundTask) {
    if (!list) return;
    const key = taskKey(next);
    list = { ...list, tasks: list.tasks.map((task) => (taskKey(task) === key ? next : task)) };
  }

  function sessionLink(task: BackgroundTask): { text: string; current: boolean } | null {
    if (!task.sessionId) return null;
    const current =
      !!session && session.id === task.sessionId && session.agentId === task.agentId;
    if (current) return scope === 'chat' ? null : { text: 'This chat', current: true };
    const title = context.sessionTitle?.(task.agentId, task.sessionId);
    return { text: title || 'Open chat', current: false };
  }

  /** The output view reported the task in another state than the list shows. */
  function noteTask(shown: BackgroundTask, latest: BackgroundTask) {
    if (latest.status !== shown.status) void reload(true);
  }
</script>

{#snippet taskRow(task: BackgroundTask)}
  {@const key = taskKey(task)}
  <BackgroundTaskRow
    {task}
    {fetchedAtMs}
    nowMs={secondTick.now}
    showAgent={scope === 'all'}
    sessionLink={sessionLink(task)}
    onOpenSession={context.openSession && task.sessionId
      ? () => context.openSession?.(task.agentId, task.sessionId!)
      : undefined}
    outputOpen={openKey === key}
    onToggleOutput={() => toggleOutput(task)}
    stale={stale.has(key)}
    busy={controls.busy[key] ?? null}
    onControl={(action) => void controls.control(task, action)}
    error={controls.errors[key] ?? null}
  />
  {#if openKey === key}
    <BackgroundTaskOutputView {task} visible={active} {api} onTask={(latest) => noteTask(task, latest)} />
  {/if}
{/snippet}

<section
  class="iris-hairline-t flex min-h-0 flex-col font-normal overflow-y-auto overscroll-contain"
  data-empty={tasks.length === 0}
  data-detail={openKey !== null}
  aria-label="Background tasks"
  data-background-tasks
  data-task-scope={scope}
>
  <div class="iris-hairline-b flex shrink-0 flex-wrap items-center justify-between gap-1 px-2 py-1">
    <div class="min-w-0 leading-tight">
      <div class="truncate text-scaled-[12px] font-normal iris-ink">Background tasks</div>
      {#if summary}
        <div class="truncate text-scaled-[10.5px] iris-dim" data-task-summary>{summary}</div>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-1">
      <div class="flex items-center gap-0.5" role="group" aria-label="Which background tasks to show">
        <button
          type="button"
          class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
          class:iris-control-active={scope === 'chat'}
          aria-pressed={scope === 'chat'}
          disabled={!session}
          title={session ? 'Tasks started from the open chat' : 'Open a chat to see its tasks'}
          data-task-scope-chat
          onclick={() => chooseScope('chat')}
        >
          This chat
        </button>
        <button
          type="button"
          class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px]"
          class:iris-control-active={scope === 'all'}
          aria-pressed={scope === 'all'}
          title="Tasks of every agent and profile"
          data-task-scope-all
          onclick={() => chooseScope('all')}
        >
          All profiles
        </button>
      </div>
      <button
        type="button"
        class="iris-control iris-focus-ring px-1.5 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
        disabled={loading}
        data-tasks-refresh
        onclick={() => void reload()}
      >
        Refresh
      </button>
    </div>
  </div>

  <div bind:this={scroller} class="min-h-0 flex-auto overflow-y-auto overscroll-contain px-1.5 py-1" data-task-list>
    {#if loadError && !tasks.length}
      <p class="iris-tint-err mb-2 rounded-lg px-2.5 py-1.5 text-scaled-[11px] leading-relaxed" role="alert" data-tasks-error>
        Background tasks could not be read: {loadError}
      </p>
    {/if}

    {#if fallback}
      <div class="iris-card-subtle space-y-1 rounded-lg p-2 text-xs" data-tasks-unsupported>
        <div class="font-normal iris-ink">{fallback.title}</div>
        <p class="leading-relaxed iris-muted">{fallback.body}</p>
        {#if fallback.fix && context.openSettings}
          <button type="button" class="iris-control px-2.5 py-1 text-scaled-[11px]" data-tasks-fix onclick={() => context.openSettings?.('gateways')}>
            Open Gateways settings
          </button>
        {/if}
      </div>
    {:else if !list}
      {#if !loadError}
        <div class="py-0.5 text-center text-xs iris-dim">Reading background tasks…</div>
      {/if}
    {:else if tasks.length === 0}
      <div class="py-0.5 text-center text-xs leading-relaxed iris-dim" data-tasks-empty>
        {#if scope === 'chat'}
          No background tasks in this chat.
        {:else}
          No agent has a background task running.
        {/if}
      </div>
    {:else}
      <div class="flex flex-col gap-0.5">
        {#each visibleRows as task (taskKey(task))}
          {@render taskRow(task)}
        {/each}
        {#if going.length === 0}
          <div class="px-1 py-1 text-scaled-[11px] iris-dim">Nothing is running now.</div>
        {/if}
        {#if finished.length > 0}
          <button
            type="button"
            class="iris-focus-ring mt-1 self-start rounded px-1 text-scaled-[10.5px] iris-muted hover:underline"
            aria-expanded={showFinished}
            data-tasks-finished-toggle
            onclick={() => {
              showFinished = !showFinished;
              if (!showFinished) {
                finishedLimit = INITIAL_VISIBLE_ROWS;
                if (finished.some((task) => taskKey(task) === openKey)) openKey = null;
              }
            }}
          >
            {showFinished ? 'Hide' : 'Show'} finished ({finished.length})
          </button>
          {#if showFinished}
            {#each finishedWindow.visible as task (taskKey(task))}
              {@render taskRow(task)}
            {/each}
            {#if finishedWindow.hiddenCount > 0}
              <div class="mt-1 flex items-center gap-1 px-0.5" data-tasks-finished-window>
                <button
                  type="button"
                  class="iris-control iris-focus-ring flex-1 px-1.5 py-0.5 text-scaled-[10.5px]"
                  data-tasks-finished-more
                  onclick={() =>
                    (finishedLimit =
                      Math.max(finishedLimit, finishedWindow.visible.length) + VISIBLE_ROWS_STEP)}
                >
                  Show more ({finishedWindow.hiddenCount.toLocaleString()} remaining)
                </button>
                <button
                  type="button"
                  class="iris-control iris-focus-ring shrink-0 px-1.5 py-0.5 text-scaled-[10.5px]"
                  data-tasks-finished-all
                  onclick={() => (finishedLimit = Number.POSITIVE_INFINITY)}
                >
                  Show all
                </button>
              </div>
            {/if}
          {/if}
        {/if}
      </div>
      {#if list.truncated}
        <p class="px-1 pt-2 text-scaled-[10.5px] iris-dim">Only the most recent tasks are listed.</p>
      {/if}
    {/if}

    {#if notListed.length > 0}
      <p class="px-1 pt-1 text-scaled-[10.5px] leading-relaxed iris-dim" data-tasks-not-listed>
        Not listed:
        {#each notListed as source, index (source.agentId)}
          {index > 0 ? '; ' : ''}{source.agentName} ({describeUnsupportedSource(source).title.toLowerCase()})
        {/each}
      </p>
    {/if}
  </div>
</section>

<style>
  /* With output open, the parent allocates the available height. Size the
     follow area against that space so its latest line stays above the fold. */
  [data-detail="true"] [data-task-list] {
    container-type: size;
  }

  @container (height < 210px) {
    [data-task-list] :global(.iris-task-row-open) {
      padding-block: 3px;
    }
  }
</style>
