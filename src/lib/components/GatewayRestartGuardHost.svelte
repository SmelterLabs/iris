<script lang="ts">
  /**
   * Renders the question asked through `confirmGatewayRestart()`: the background tasks a
   * gateway restart would interrupt, with Cancel, stop-and-continue and continue-anyway.
   * Mounted once in `App.svelte`; nothing else should mount it.
   */
  import { describeTaskStatus, displayTaskLabel, formatTaskElapsed, taskKey } from '../backgroundTasks';
  import {
    gatewayRestartGuardState,
    settleGatewayRestartGuard,
    stopTasksAndContinue,
  } from '../gatewayRestartGuard.svelte';

  let dialogEl = $state<HTMLDivElement | null>(null);
  const pending = $derived(gatewayRestartGuardState.current);
  const count = $derived(pending?.tasks.length ?? 0);
  const failed = $derived(pending ? Object.keys(pending.failures).length > 0 : false);

  function buttons(): HTMLButtonElement[] {
    return dialogEl
      ? [...dialogEl.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      : [];
  }

  /** Cancel, so Enter cannot restart by accident. */
  function focusInitial() {
    dialogEl?.querySelector<HTMLButtonElement>('[data-restart-guard-cancel]')?.focus();
  }

  function handleKeydown(e: KeyboardEvent) {
    // Nothing under the dialog reacts to keys while it is open.
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!pending?.stopping) settleGatewayRestartGuard(false);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const items = buttons();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const step = e.shiftKey ? -1 : 1;
      const next = current < 0 ? 0 : (current + step + items.length) % items.length;
      items[next].focus();
    }
  }

  function handleFocusIn(e: FocusEvent) {
    if (dialogEl && e.target instanceof Node && !dialogEl.contains(e.target)) focusInitial();
  }

  $effect(() => {
    if (!pending?.id || !dialogEl) return;
    focusInitial();
    window.addEventListener('keydown', handleKeydown, true);
    document.addEventListener('focusin', handleFocusIn);
    return () => {
      window.removeEventListener('keydown', handleKeydown, true);
      document.removeEventListener('focusin', handleFocusIn);
    };
  });
</script>

{#if pending}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop fixed inset-0 z-[65] flex items-center justify-center p-4"
    data-restart-guard-backdrop
    onclick={(e) => {
      if (e.target === e.currentTarget && !pending.stopping) settleGatewayRestartGuard(false);
    }}
  >
    <div
      bind:this={dialogEl}
      class="iris-float flex max-h-full w-full max-w-md flex-col p-5"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="iris-restart-guard-title"
      aria-describedby="iris-restart-guard-body"
      data-restart-guard
    >
      <h2 id="iris-restart-guard-title" class="text-sm font-semibold iris-ink">
        {count === 1 ? 'A background task is still running' : `${count} background tasks are still running`}
      </h2>
      <div id="iris-restart-guard-body" class="mt-2 space-y-1.5 text-xs leading-relaxed">
        <p class="iris-text">
          Restarting the gateway{pending.hostName ? ` on ${pending.hostName}` : ''} interrupts
          {count === 1 ? 'it' : 'them'}: a task may be ended, or keep running where Iris and its
          agent can no longer read its output.
        </p>
        <p class="iris-muted" data-restart-guard-resume-note>
          If you continue, Iris asks the agent that started {count === 1 ? 'it' : 'each one'} to
          start it again after the restart if it is still needed. This needs
          <span class="iris-text">Resume active sessions after restarts</span> on.
        </p>
      </div>

      <ul class="mt-3 min-h-0 space-y-1 overflow-y-auto" data-restart-guard-tasks>
        {#each pending.tasks as task (taskKey(task))}
          {@const state = describeTaskStatus(task)}
          {@const failure = pending.failures[taskKey(task)]}
          <li class="iris-card-subtle rounded-lg px-2.5 py-1.5 text-xs" data-restart-guard-task={task.id}>
            <div class="flex items-baseline justify-between gap-2">
              <span class="min-w-0 truncate font-medium iris-ink" title={task.command}>
                {displayTaskLabel(task)}
              </span>
              <span class="shrink-0 text-scaled-[10.5px] iris-dim">
                {state.label} · {formatTaskElapsed(task.elapsedSecs)}
              </span>
            </div>
            <div class="truncate text-scaled-[10.5px] iris-muted">
              {task.agentName}{task.profile ? ` · ${task.profile}` : ''}
            </div>
            {#if failure}
              <p class="mt-1 text-scaled-[10.5px]" style="color: var(--err-ink)" role="alert">
                Not stopped: {failure}
              </p>
            {/if}
          </li>
        {/each}
      </ul>

      <div class="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          data-restart-guard-cancel
          class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={pending.stopping}
          onclick={() => settleGatewayRestartGuard(false)}
        >
          Cancel
        </button>
        <button
          type="button"
          data-restart-guard-proceed
          class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={pending.stopping}
          title="{pending.actionLabel} and leave the tasks as they are"
          onclick={() => settleGatewayRestartGuard(true)}
        >
          Continue without stopping
        </button>
        <button
          type="button"
          data-restart-guard-stop
          class="iris-btn-danger px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
          disabled={pending.stopping}
          onclick={() => void stopTasksAndContinue()}
        >
          {pending.stopping
            ? 'Stopping…'
            : failed
              ? 'Try stopping again'
              : count === 1
                ? 'Stop task and continue'
                : 'Stop tasks and continue'}
        </button>
      </div>
    </div>
  </div>
{/if}
