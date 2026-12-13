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
  import { untrack } from 'svelte';
  import {
    activeTasks,
    backgroundTaskApi,
    describeControlFailure,
    describeUnsupportedSource,
    isTaskActive,
    lastingUnsupportedSources,
    summarizeTasks,
    TASK_LIST_POLL_MS,
    taskKey,
    type BackgroundTaskApi,
  } from '../backgroundTasks';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import type { RightRailContext } from '../rightRailTabs';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import type { BackgroundTask, BackgroundTaskAction, BackgroundTaskList } from '../types';
  import BackgroundTaskOutputView from './BackgroundTaskOutputView.svelte';
  import BackgroundTaskRow from './BackgroundTaskRow.svelte';

  /**
   * The background tasks section of the rail's Agents tab: the long-running commands agents
   * started in the background, for the open chat or for every agent, with their output and
   * the Pause, Resume and Stop controls.
   *
   * The list is read when the section comes on screen, when the scope or the chat changes,
   * when the window regains focus and on Refresh. It is read again every few seconds only
   * while it is on screen and shows a task that is still going (or a gateway that is still
   * connecting); the one-second clock for the run times is held under the same condition.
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
  let openKey = $state<string | null>(null);
  let showFinished = $state(false);
  let busy = $state<Record<string, BackgroundTaskAction>>({});
  let errors = $state<Record<string, string>>({});

  const tasks = $derived(list?.tasks ?? []);
  const going = $derived(activeTasks(tasks));
  const finished = $derived(tasks.filter((task) => !isTaskActive(task)));
  const summary = $derived(summarizeTasks(tasks));
  const connecting = $derived(
    (list?.sources ?? []).some((source) => !source.supported && source.reason === 'connecting'),
  );
  const notListed = $derived(scope === 'all' && list?.supported ? lastingUnsupportedSources(list) : []);
  const fallback = $derived.by(() => {
    if (!list || list.supported) return null;
    const source = lastingUnsupportedSources(list)[0] ?? list.sources[0];
    if (source) return describeUnsupportedSource(source);
    return {
      title: 'Background tasks are not available',
      body: 'No connected agent can list its background tasks.',
    };
  });

  let generation = 0;

  /** Read the list again. `quiet` keeps the Refresh button as it is (the periodic read). */
  export async function reload(quiet = false) {
    const mine = ++generation;
    const current = session;
    const which = scope;
    if (!quiet) loading = true;
    try {
      const answer =
        which === 'chat' && current
          ? await api.list(current.agentId, { sessionId: current.id, includeExited: true })
          : await api.listAll({ includeExited: true });
      if (mine !== generation) return;
      list = answer;
      fetchedAtMs = Date.now();
      loadError = null;
      if (openKey && !answer.tasks.some((task) => taskKey(task) === openKey)) openKey = null;
    } catch (err) {
      if (mine !== generation) return;
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      if (mine === generation) loading = false;
    }
  }

  function chooseScope(next: BackgroundTaskScope) {
    if (!session || next === chosenScope) return;
    chosenScope = next;
    rememberedScope = next;
  }

  // Another chat or scope: what was shown belongs to the previous one. Declared before the
  // effect that reads, so that one starts from the emptied list.
  $effect(() => {
    void scope;
    void session?.id;
    void session?.agentId;
    untrack(() => {
      list = null;
      openKey = null;
      errors = {};
    });
  });

  // Read when the section comes on screen and whenever what it lists changes: the scope,
  // the chat, or the chat's activity (a turn that ended may have started or ended a task).
  $effect(() => {
    if (!active) return;
    void scope;
    void session?.id;
    void session?.agentId;
    void session?.updatedAt;
    void session?.status;
    untrack(() => void reload(list !== null));
  });

  const watching = $derived(active && (going.length > 0 || connecting));

  $effect(() => {
    if (!watching) return;
    const timer = setInterval(() => void reload(true), TASK_LIST_POLL_MS);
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

  async function control(task: BackgroundTask, action: BackgroundTaskAction) {
    const key = taskKey(task);
    if (busy[key]) return;
    if (action === 'stop') {
      const confirmed = await confirmDialog({
        title: 'Stop background task?',
        message: `${quoteSubject(task.label, 'This task')} is ${
          task.status === 'paused' ? 'paused' : 'still running'
        } for ${task.agentName}.`,
        detail:
          'The process and everything it started are terminated. Work it has not saved is lost, and it cannot be resumed.',
        confirmLabel: 'Stop task',
        destructive: true,
      });
      if (!confirmed) return;
    }
    busy = { ...busy, [key]: action };
    const { [key]: _cleared, ...restErrors } = errors;
    errors = restErrors;
    try {
      const result = await api.control(task.agentId, task.id, action);
      const failure = !result.supported
        ? describeUnsupportedSource({ reason: result.reason, message: result.message || null }).body
        : describeControlFailure(result);
      if (failure) errors = { ...errors, [key]: failure };
      if (result.task) replaceTask(result.task);
    } catch (err) {
      errors = { ...errors, [key]: err instanceof Error ? err.message : String(err) };
    } finally {
      const { [key]: _done, ...restBusy } = busy;
      busy = restBusy;
      void reload(true);
    }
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
    onToggleOutput={() => (openKey = openKey === key ? null : key)}
    busy={busy[key] ?? null}
    onControl={(action) => void control(task, action)}
    error={errors[key] ?? null}
  />
  {#if openKey === key}
    <BackgroundTaskOutputView {task} visible={active} {api} onTask={(latest) => noteTask(task, latest)} />
  {/if}
{/snippet}

<section
  class="flex min-h-0 flex-col"
  aria-label="Background tasks"
  data-background-tasks
  data-task-scope={scope}
>
  <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
    <div class="min-w-0">
      <div class="truncate text-scaled-[12px] font-medium iris-ink">Background tasks</div>
      {#if summary}
        <div class="truncate text-scaled-[10.5px] iris-dim" data-task-summary>{summary}</div>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-1.5">
      <div class="flex items-center gap-0.5" role="group" aria-label="Which background tasks to show">
        <button
          type="button"
          class="iris-control iris-focus-ring px-2 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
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
          class="iris-control iris-focus-ring px-2 py-0.5 text-scaled-[10.5px]"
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
        class="iris-control iris-focus-ring px-2 py-0.5 text-scaled-[10.5px] disabled:opacity-50"
        disabled={loading}
        data-tasks-refresh
        onclick={() => void reload()}
      >
        Refresh
      </button>
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-y-auto p-2.5">
    {#if loadError}
      <p class="iris-tint-err mb-2 rounded-lg px-2.5 py-1.5 text-scaled-[11px] leading-relaxed" role="alert" data-tasks-error>
        Background tasks could not be read: {loadError}
      </p>
    {/if}

    {#if fallback}
      <div class="iris-card-subtle space-y-1.5 rounded-lg p-3 text-xs" data-tasks-unsupported>
        <div class="font-medium iris-ink">{fallback.title}</div>
        <p class="leading-relaxed iris-muted">{fallback.body}</p>
      </div>
    {:else if !list}
      {#if !loadError}
        <div class="py-4 text-center text-xs iris-dim">Reading background tasks…</div>
      {/if}
    {:else if tasks.length === 0}
      <div class="py-4 text-center text-xs leading-relaxed iris-dim" data-tasks-empty>
        {#if scope === 'chat'}
          No background tasks in this chat. Commands the agent leaves running in the background
          (a dev server, a test run) are listed here.
        {:else}
          No agent has a background task running.
        {/if}
      </div>
    {:else}
      <div class="flex flex-col gap-1">
        {#each going as task (taskKey(task))}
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
            onclick={() => (showFinished = !showFinished)}
          >
            {showFinished ? 'Hide' : 'Show'} finished ({finished.length})
          </button>
          {#if showFinished}
            {#each finished as task (taskKey(task))}
              {@render taskRow(task)}
            {/each}
          {/if}
        {/if}
      </div>
      {#if list.truncated}
        <p class="px-1 pt-2 text-scaled-[10.5px] iris-dim">Only the most recent tasks are listed.</p>
      {/if}
    {/if}

    {#if notListed.length > 0}
      <p class="px-1 pt-3 text-scaled-[10.5px] leading-relaxed iris-dim" data-tasks-not-listed>
        Not listed:
        {#each notListed as source, index (source.agentId)}
          {index > 0 ? '; ' : ''}{source.agentName} ({describeUnsupportedSource(source).title.toLowerCase()})
        {/each}
      </p>
    {/if}
  </div>
</section>
