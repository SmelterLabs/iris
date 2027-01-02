<script lang="ts">
  import type { ActiveSessionHint, AgentConfig, SessionSummary } from '../types';
  import {
    formatStoppedTasksSummary,
    resolveRestartSessionLabel,
    type RestartResumeNotice,
  } from '../restartResume';

  const MAX_VISIBLE_STOPPED_CHATS = 4;

  interface Props {
    notice: RestartResumeNotice | null;
    sessions?: readonly Readonly<SessionSummary>[];
    agents?: readonly Readonly<AgentConfig>[];
    onDismiss: () => void;
    onOpenSession?: (target: ActiveSessionHint) => void;
  }

  let { notice, sessions = [], agents = [], onDismiss, onOpenSession }: Props = $props();

  let showAllStopped = $state(false);
  let lastRestartId = '';

  $effect(() => {
    const id = notice?.restartId ?? '';
    if (id !== lastRestartId) {
      lastRestartId = id;
      showAllStopped = false;
    }
  });

  const waitingKeys = $derived(
    new Set((notice?.waitingSessions ?? []).map((w) => `${w.agentId}:${w.sessionId}`)),
  );

  const stoppedTargets = $derived.by(() => {
    if (!notice || notice.stoppedTaskSessions.length === 0) return [];
    return notice.stoppedTaskSessions.map((item) => {
      const key = `${item.agentId}:${item.sessionId}`;
      const resolved = resolveRestartSessionLabel(item, sessions, agents);
      const isAlsoWaiting = waitingKeys.has(key);
      const inlineTaskHint =
        item.taskLabels.length > 0 ? formatStoppedTasksSummary(item, 2) : null;
      const tooltipTaskSummary = formatStoppedTasksSummary(item, 4);
      const detailParts: string[] = [];
      if (isAlsoWaiting) {
        detailParts.push('waiting for approval or answer');
      }
      if (item.taskLabels.length > 0) {
        const heading =
          item.taskCount === 1 ? 'stopped task' : `${item.taskCount} stopped tasks`;
        detailParts.push(`${heading}: ${tooltipTaskSummary}`);
      } else {
        detailParts.push(tooltipTaskSummary);
      }
      return {
        ...item,
        key,
        displayLabel: resolved.displayLabel,
        isAlsoWaiting,
        inlineTaskHint,
        tooltip: `Open "${resolved.displayLabel}" — ${detailParts.join(' · ')}`,
      };
    });
  });

  const stoppedKeys = $derived(new Set(stoppedTargets.map((item) => item.key)));

  const remainingWaiting = $derived(
    (notice?.waitingSessions ?? []).filter((w) => !stoppedKeys.has(`${w.agentId}:${w.sessionId}`)),
  );
  const firstRemainingWaiting = $derived(remainingWaiting[0] ?? null);

  const visibleStoppedTargets = $derived(
    showAllStopped ? stoppedTargets : stoppedTargets.slice(0, MAX_VISIBLE_STOPPED_CHATS),
  );
  const hiddenStoppedCount = $derived(
    Math.max(0, stoppedTargets.length - visibleStoppedTargets.length),
  );
</script>

{#if notice}
  <div
    role="status"
    aria-live="polite"
    data-testid="restart-resume-toast"
    data-phone-ui
    class="flex shrink-0 items-start justify-between gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs {notice.tone === 'warn'
      ? 'iris-tint-warn'
      : 'iris-tint-info'}"
  >
    <div class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span
          class="inline-block h-2 w-2 shrink-0 rounded-full {notice.tone === 'warn'
            ? 'bg-amber-400'
            : 'bg-sky-400'}"
          aria-hidden="true"
        ></span>
        <span class="font-medium tracking-tight">{notice.headline}</span>
        {#if notice.detail}
          <span class="text-scaled-[11px] opacity-85">{notice.detail}</span>
        {/if}
      </div>

      {#if stoppedTargets.length > 0 || (firstRemainingWaiting && onOpenSession)}
        <div
          class="flex min-w-0 flex-wrap items-center gap-1.5"
          data-stopped-task-targets={stoppedTargets.length > 0 ? '' : undefined}
        >
          {#if stoppedTargets.length === 1}
            {@const item = stoppedTargets[0]}
            {#if onOpenSession}
              <button
                type="button"
                class="iris-control inline-flex max-w-full min-w-0 items-center gap-1.5 px-2 py-0.5 text-scaled-[11px] font-medium"
                data-stopped-task-chat={item.key}
                title={item.tooltip}
                onclick={() => onOpenSession({ agentId: item.agentId, sessionId: item.sessionId })}
              >
                <span class="max-w-[18rem] truncate">Open "{item.displayLabel}"</span>
                {#if item.inlineTaskHint}
                  <span class="max-w-[12rem] truncate font-normal opacity-75">
                    · {item.inlineTaskHint}
                  </span>
                {/if}
              </button>
            {:else}
              <span
                class="text-scaled-[11px] font-medium"
                data-stopped-task-chat={item.key}
                title={item.tooltip}
              >
                {item.displayLabel}{#if item.inlineTaskHint} · {item.inlineTaskHint}{/if}
              </span>
            {/if}
          {:else if stoppedTargets.length > 1}
            <span class="text-scaled-[11px] opacity-80">Stopped in:</span>
            {#each visibleStoppedTargets as item (item.key)}
              {#if onOpenSession}
                <button
                  type="button"
                  class="iris-control inline-flex max-w-full min-w-0 items-center gap-1 px-2 py-0.5 text-scaled-[11px] font-medium"
                  data-stopped-task-chat={item.key}
                  title={item.tooltip}
                  onclick={() =>
                    onOpenSession({ agentId: item.agentId, sessionId: item.sessionId })}
                >
                  <span class="max-w-[14rem] truncate">{item.displayLabel}</span>
                  {#if item.taskCount > 1}
                    <span class="shrink-0 font-normal opacity-75">({item.taskCount})</span>
                  {/if}
                </button>
              {:else}
                <span
                  class="text-scaled-[11px] font-medium"
                  data-stopped-task-chat={item.key}
                  title={item.tooltip}
                >
                  {item.displayLabel}{#if item.taskCount > 1} ({item.taskCount}){/if}
                </span>
              {/if}
            {/each}
            {#if hiddenStoppedCount > 0}
              <button
                type="button"
                class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium opacity-85 hover:opacity-100"
                data-stopped-task-toggle
                onclick={() => (showAllStopped = true)}
              >
                +{hiddenStoppedCount} more
              </button>
            {:else if showAllStopped && stoppedTargets.length > MAX_VISIBLE_STOPPED_CHATS}
              <button
                type="button"
                class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium opacity-85 hover:opacity-100"
                data-stopped-task-toggle
                onclick={() => (showAllStopped = false)}
              >
                Show fewer
              </button>
            {/if}
          {/if}

          {#if firstRemainingWaiting && onOpenSession}
            <button
              type="button"
              class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium"
              onclick={() => onOpenSession(firstRemainingWaiting)}
            >
              {remainingWaiting.length === 1 ? 'Open waiting chat' : 'Open first waiting chat'}
            </button>
          {/if}
        </div>
      {/if}
    </div>

    <button
      type="button"
      class="shrink-0 rounded px-1.5 py-0.5 text-scaled-[11px] opacity-75 transition-opacity hover:opacity-100"
      aria-label="Dismiss restart resume notice"
      title="Dismiss"
      onclick={onDismiss}
    >
      ×
    </button>
  </div>
{/if}
