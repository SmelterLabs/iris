<script lang="ts">
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive, subagentSessionKey, type SubagentApi } from '../subagents';
  import { subagentTitle, summarizeSubagentBatch } from '../subagentView';
  import BackgroundTasksPanel from './BackgroundTasksPanel.svelte';
  import SubagentRow from './SubagentRow.svelte';
  import SubagentStreamPane from './SubagentStreamPane.svelte';
  import AttachmentPreviewDialog, { type PreviewSubject } from './AttachmentPreviewDialog.svelte';

  let { active, context, api }: RightRailTabProps & { api?: SubagentApi } = $props();
  let preview = $state<PreviewSubject | null>(null);
  let region = $state<HTMLDivElement>();
  let tasksPanel = $state<{ reload: () => Promise<void> } | null>(null);

  const session = $derived(context.session);
  const roster = $derived(context.subagents ?? null);
  const items = $derived(roster?.items ?? []);
  const supported = $derived(roster ? roster.supported : true);
  const summary = $derived(summarizeSubagentBatch(items));
  const hasAnyActive = $derived(items.some((item) => isSubagentActive(item.status)));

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

<div class="flex h-full min-h-0 flex-col" data-agents-tab>
  <div class="flex min-h-0 flex-1 flex-col" bind:this={region} role="region" aria-label="Sub-agents">
  {#if session && detail}
    {#key subagentSessionKey(session.agentId, session.id)}
      <SubagentStreamPane
        {roster}
        {api}
        agentId={session.agentId}
        sessionId={session.id}
        onRefresh={context.onRefreshSubagents}
        onPreview={(subject) => (preview = subject)}
      />
      <AttachmentPreviewDialog subject={preview} onClose={() => (preview = null)} />
    {/key}
  {:else if !session}
    <div class="flex flex-1 items-center justify-center p-6 text-center text-xs iris-dim">
      Select a chat to see its delegated sub-agents.
    </div>
  {:else if !supported && items.length === 0}
    <div class="p-4">
      <div class="iris-card-subtle space-y-1.5 rounded-lg p-3 text-xs">
        <div class="font-medium iris-ink">Native session connection required</div>
        <p class="leading-relaxed iris-muted">
          This host is connected over the legacy HTTP API. Live sub-agents, their transcripts,
          steer and stop are available on hosts using the native Hermes session connection.
        </p>
      </div>
    </div>
  {:else}
    <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <div class="truncate text-scaled-[12px] font-medium iris-ink">
          {items.length > 0 ? summary.headline : 'This chat'}
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        {#if items.length >= 2 && context.onCompareSubagents}
          <button
            type="button"
            class="iris-control iris-focus-ring shrink-0 px-2 py-0.5 text-scaled-[10.5px]"
            data-rail-compare-subagents
            onclick={() => context.onCompareSubagents?.(items[0]?.subagentId, items[1]?.subagentId)}
          >
            Compare
          </button>
        {/if}
        <button
          type="button"
          class="iris-control iris-focus-ring shrink-0 px-2 py-0.5 text-scaled-[10.5px]"
          data-rail-refresh-subagents
          onclick={() => context.onRefreshSubagents?.()}
        >
          Refresh
        </button>
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto p-2.5">
      {#if items.length === 0}
        <div class="py-8 text-center text-xs leading-relaxed iris-dim">
          No delegated sub-agents in this chat yet. When {session.agentName} hands work to
          sub-agents, they are listed here.
        </div>
      {:else}
        <!-- The same compact rows as the agent pane in the chat. -->
        <div class="flex flex-col gap-1">
          {#each items as worker (worker.subagentId)}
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
        </div>
        <p class="px-1 pt-3 text-scaled-[10.5px] leading-relaxed iris-dim">
          Select a sub-agent to see its stream.
        </p>
      {/if}
    </div>
  {/if}
  </div>

  <div class="iris-hairline-t flex max-h-[60%] min-h-0 shrink-0 flex-col">
    <BackgroundTasksPanel bind:this={tasksPanel} {active} {context} />
  </div>
</div>
