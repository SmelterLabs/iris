<script lang="ts">
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import { chatSubagentMenu } from '../contextMenus/subagents';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import { isSubagentActive } from '../subagents';
  import { subagentTitle, summarizeSubagentBatch } from '../subagentView';
  import BackgroundTasksPanel from './BackgroundTasksPanel.svelte';
  import SubagentRow from './SubagentRow.svelte';

  /**
   * The rail's Agents tab: the roster of the open chat's sub-agents, live and finished, with
   * Refresh and Compare.
   *
   * A row is the same control as a pill in the chat or a row of the agent pane: it toggles
   * the shared inspected worker (`subagentInspection`), and the stream pane beside the chat
   * shows that worker. A right-click offers the same items as a pill. The tab keeps no
   * selection and reads nothing about a single worker.
   *
   * Below the roster is the background tasks section (`BackgroundTasksPanel`): the commands
   * agents left running, for this chat or for every agent. It is shown without an open chat
   * too.
   */
  let { active, context }: RightRailTabProps = $props();

  let tasksPanel = $state<{ reload: () => Promise<void> } | null>(null);

  const session = $derived(context.session);
  const roster = $derived(context.subagents ?? null);
  const items = $derived(roster?.items ?? []);
  const supported = $derived(roster ? roster.supported : true);
  const summary = $derived(summarizeSubagentBatch(items));
  const hasAnyActive = $derived(items.some((item) => isSubagentActive(item.status)));

  // The clock runs only while the tab shows a running worker's timer.
  $effect(() => {
    if (active && hasAnyActive) return holdSecondTick();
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
  <div class="flex min-h-0 flex-1 flex-col" role="region" aria-label="Sub-agents">
  {#if !session}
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
              selected={subagentInspection.inspectedId === worker.subagentId}
              nowMs={secondTick.now}
              data-rail-subagent={worker.subagentId}
              menu={{
                label: `Sub-agent ${subagentTitle(worker)}`,
                exclusive: true,
                items: () =>
                  chatSubagentMenu(worker, { supported, items }, null, context.onCompareSubagents),
              }}
              onclick={() => subagentInspection.toggle(worker.subagentId)}
            />
          {/each}
        </div>
        <p class="px-1 pt-3 text-scaled-[10.5px] leading-relaxed iris-dim">
          Click a sub-agent to open its stream beside the chat; click it again to close it.
        </p>
      {/if}
    </div>
  {/if}
  </div>

  <div class="iris-hairline-t flex max-h-[60%] min-h-0 shrink-0 flex-col">
    <BackgroundTasksPanel bind:this={tasksPanel} {active} {context} />
  </div>
</div>
