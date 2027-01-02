<script lang="ts">
  import { untrack } from 'svelte';
  import { artifactSessionKey, openInArtifacts } from '../artifacts';
  import type { BackgroundTaskApi } from '../backgroundTasks';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import {
    INITIAL_VISIBLE_ROWS,
    VISIBLE_ROWS_STEP,
    requiredWindowLimit,
    sliceInitialListWindow,
  } from '../initialListWindow';
  import { railRequests } from '../railRequests.svelte';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import {
    extractSessionFilesFromRun,
    isPathInSessionChanges,
    mergeSessionTouchedFiles,
    sessionChangedFileKeys,
  } from '../sessionChanges';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, subagentSessionKey, type SubagentApi } from '../subagents';
  import { subagentTitle, summarizeSubagentBatch } from '../subagentView';
  import BackgroundTasksPanel from './BackgroundTasksPanel.svelte';
  import SubagentRow from './SubagentRow.svelte';
  import SubagentStreamPane from './SubagentStreamPane.svelte';
  import AttachmentPreviewDialog, { type PreviewSubject } from './AttachmentPreviewDialog.svelte';

  let { active, context, api, taskApi }: RightRailTabProps & {
    api?: SubagentApi;
    taskApi?: BackgroundTaskApi;
  } = $props();
  let preview = $state<PreviewSubject | null>(null);
  let region = $state<HTMLDivElement>();
  let tasksPanel = $state<{ reload: () => Promise<void> } | null>(null);

  const session = $derived(context.session);
  const sessionKey = $derived(artifactSessionKey(session));
  const sessionBaseDir = $derived(
    session?.cwd?.trim() || session?.gitRepoRoot?.trim() || context.projectRoot?.trim() || null,
  );
  const sessionChangedKeys = $derived.by(() => {
    const history =
      context.sessionHistoryFiles && context.sessionHistoryFiles.sessionKey === sessionKey
        ? context.sessionHistoryFiles
        : null;
    const live = extractSessionFilesFromRun(context.activeRun ?? null, sessionBaseDir, history?.callIds);
    const merged = mergeSessionTouchedFiles(history?.files ?? [], live, sessionBaseDir);
    return sessionChangedFileKeys(merged, sessionBaseDir);
  });

  function openStepFile(path: string) {
    if (!session) return;
    openInArtifacts({
      path,
      agentId: session.agentId,
      base: sessionBaseDir,
      sessionKey,
    });
  }

  const seeStepFileInChanges = $derived(
    context.openRailTab
      ? (path: string) => {
          railRequests.showSessionChanges(path);
          context.openRailTab?.('changes');
        }
      : null,
  );

  function isStepFileInChanges(path: string): boolean {
    return isPathInSessionChanges(path, sessionBaseDir, sessionChangedKeys);
  }

  const sessionIdentity = $derived(
    session ? `${session.hostId}::${subagentSessionKey(session.agentId, session.id)}` : null,
  );
  const roster = $derived(context.subagents ?? null);
  const items = $derived(roster?.items ?? []);
  const supported = $derived(roster ? roster.supported : true);
  const summary = $derived(summarizeSubagentBatch(items));
  const hasAnyActive = $derived(items.some((item) => isSubagentActive(item.status)));

  let visibleLimit = $state(INITIAL_VISIBLE_ROWS);
  let lastSessionIdentity = untrack(() => sessionIdentity);
  $effect.pre(() => {
    const next = sessionIdentity;
    if (next !== lastSessionIdentity) {
      lastSessionIdentity = next;
      visibleLimit = INITIAL_VISIBLE_ROWS;
    }
  });

  const requiredLimit = $derived(
    requiredWindowLimit(
      items,
      subagentInspection.inspectedId,
      (worker) => worker.subagentId,
      (worker) => isSubagentActive(worker.status),
    ),
  );
  $effect.pre(() => {
    if (requiredLimit > visibleLimit) visibleLimit = requiredLimit;
  });
  const effectiveLimit = $derived(Math.max(visibleLimit, requiredLimit));
  const rosterWindow = $derived(
    sliceInitialListWindow(items, effectiveLimit, (worker) => isSubagentActive(worker.status)),
  );

  const detail = $derived(active && items.some((item) => item.subagentId === subagentInspection.inspectedId));

  // Restore keyboard navigation when the roster replaces the detail.
  let previousId: string | null = null;
  $effect(() => {
    if (detail) previousId = subagentInspection.inspectedId;
    else if (previousId) {
      if (active) {
        const rows = region?.querySelectorAll<HTMLButtonElement>('[data-rail-subagent]');
        Array.from(rows ?? []).find((row) => row.dataset.railSubagent === previousId)?.focus();
      }
      previousId = null;
      preview = null;
    }
  });

  // The clock runs only while the tab shows a running worker's timer.
  $effect(() => {
    if (active && !detail && hasAnyActive) return holdSecondTick();
  });

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('agents', () => {
      const refresh = context.onRefreshSubagents;
      return {
        reload: {
          run: () => {
            if (session) refresh?.();
            void tasksPanel?.reload();
          },
        },
      };
    }),
  );
</script>

<div class="agents flex h-full min-h-0 flex-col font-normal" data-agents-tab>
  <div class="workers flex min-h-0 flex-col overflow-y-auto overscroll-contain"
    data-empty={!session || !items.length} data-detail={detail}
    bind:this={region} role="region" aria-label="Sub-agents">
  {#if session && detail}
    {#key subagentSessionKey(session.agentId, session.id)}
      <SubagentStreamPane
        {roster}
        {api}
        agentId={session.agentId}
        sessionId={session.id}
        cwd={session.cwd}
        onRefresh={context.onRefreshSubagents}
        onPreview={(subject) => (preview = subject)}
        onOpenFile={openStepFile}
        onSeeInChanges={seeStepFileInChanges}
        isFileInChanges={isStepFileInChanges}
      />
      <AttachmentPreviewDialog subject={preview} onClose={() => (preview = null)} />
    {/key}
  {:else if !session}
    <div class="flex items-center justify-center p-2 text-center text-xs iris-dim">
      Select a chat to see its delegated sub-agents.
    </div>
  {:else if !supported && items.length === 0}
    <div class="p-2">
      <div class="iris-card-subtle space-y-1 rounded-lg p-2 text-xs">
        <div class="font-normal iris-ink">Native session connection required</div>
        <p class="leading-relaxed iris-muted">
          Live sub-agents require a native Hermes session connection.
        </p>
      </div>
    </div>
  {:else}
    <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-1 px-2 py-1">
      <div class="min-w-0">
        <div class="truncate text-scaled-[12px] font-normal iris-ink compact:whitespace-normal">
          {items.length > 0 ? summary.headline : 'Sub-agents'}
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        {#if items.length >= 2 && context.onCompareSubagents}
          <button
            type="button"
            class="iris-control iris-focus-ring shrink-0 px-1.5 py-0.5 text-scaled-[10.5px]"
            data-rail-compare-subagents
            title="Compare the current run's sub-agents side by side"
            onclick={() => context.onCompareSubagents?.()}
          >
            Compare
          </button>
        {/if}
        <button
          type="button"
          class="iris-control iris-focus-ring shrink-0 px-1.5 py-0.5 text-scaled-[10.5px]"
          data-rail-refresh-subagents
          onclick={() => context.onRefreshSubagents?.()}
        >
          Refresh
        </button>
      </div>
    </div>

    <div class="min-h-0 overflow-y-auto overscroll-contain px-1.5 py-1">
      {#if items.length === 0}
        <div class="text-center text-xs leading-relaxed iris-dim">
          No delegated sub-agents in this chat yet.
        </div>
      {:else}
        <!-- The same compact rows as the agent pane in the chat. -->
        <div class="flex flex-col gap-0.5">
          {#each rosterWindow.visible as worker (worker.subagentId)}
            <SubagentRow
              {worker}
              selected={false}
              nowMs={secondTick.now}
              data-rail-subagent={worker.subagentId}
              menu={{
                label: `Sub-agent ${subagentTitle(worker)}`,
                exclusive: true,
                items: () =>
                  chatSubagentMenu(worker, { supported, items }, null, context.onCompareSubagents),
              }}
              onclick={() => subagentInspection.select(worker.subagentId)}
            />
          {/each}
          {#if rosterWindow.hiddenCount > 0}
            <div class="mt-1 flex items-center gap-1 px-0.5" data-rail-subagents-window>
              <button
                type="button"
                class="iris-control iris-focus-ring flex-1 px-1.5 py-0.5 text-scaled-[10.5px]"
                data-rail-subagents-more
                onclick={() =>
                  (visibleLimit =
                    Math.max(visibleLimit, rosterWindow.visible.length) + VISIBLE_ROWS_STEP)}
              >
                Show more ({rosterWindow.hiddenCount.toLocaleString()} remaining)
              </button>
              <button
                type="button"
                class="iris-control iris-focus-ring shrink-0 px-1.5 py-0.5 text-scaled-[10.5px]"
                data-rail-subagents-all
                onclick={() => (visibleLimit = Number.POSITIVE_INFINITY)}
              >
                Show all
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
  </div>

  <BackgroundTasksPanel bind:this={tasksPanel} {active} {context} api={taskApi} />
</div>

<style>
  /* Two busy sections share the height. A summary yields space to open detail,
     and an empty section needs only its heading and hint. */
  .workers,
  .agents > :global([data-background-tasks]) {
    flex: 1 1 0;
  }
  .workers[data-empty="true"],
  .agents > :global([data-background-tasks][data-empty="true"]) {
    flex: 0 1 auto;
    max-height: 40%;
  }
  .agents:has(> :global([data-background-tasks][data-detail="true"])) .workers[data-detail="false"],
  .workers[data-detail="true"] + :global([data-background-tasks][data-detail="false"]) {
    flex: 0 1 auto;
    max-height: 45%;
  }
</style>
