<script lang="ts">
  import { describeToolAction } from '../plainActivity';
  import type { SubagentState } from '../subagents';
  import { buildSubagentStream } from '../subagentStream';
  import { cleanSubagentText, formatSubagentActivityLine } from '../subagentView';
  import type { PersistedMessage } from '../types';

  /**
   * What a worker is doing, for a compare column whose worker has not finished: the current
   * step, its latest thought and the steps before it, newest first. It follows the roster's
   * live events; the stored transcript fills in what happened before Iris was listening.
   */
  interface Props {
    worker: SubagentState;
    messages: PersistedMessage[];
    /** The messages reach back to the worker's task. */
    complete: boolean;
  }

  let { worker, messages, complete }: Props = $props();

  const RECENT_STEPS = 8;

  const stream = $derived(buildSubagentStream(worker, messages, { complete }));
  const now = $derived(formatSubagentActivityLine(worker));
  const thought = $derived(cleanSubagentText(stream.reasoning));
  const steps = $derived(
    stream.steps
      .filter((step) => step.state !== 'running')
      .slice(-RECENT_STEPS)
      .reverse(),
  );
</script>

<div class="min-w-0 space-y-3 break-words" data-compare-activity>
  <p class="font-semibold" data-compare-now>{now}</p>
  {#if thought && thought !== now}
    <p class="line-clamp-4 iris-muted" data-compare-thought>{thought}</p>
  {/if}
  {#if steps.length > 0}
    <div>
      <p class="mb-1 text-scaled-[11px] iris-dim">Latest steps</p>
      <ul class="space-y-1">
        {#each steps as step (step.id)}
          <li class="flex min-w-0 gap-1.5 iris-muted" data-compare-step={step.state}>
            <span class="shrink-0 {step.state === 'error' ? 'iris-compare-step-failed' : 'iris-dim'}" aria-hidden="true">
              {step.state === 'error' ? '✕' : '✓'}
            </span>
            <span class="min-w-0 truncate" title={step.summary || step.name}>
              {describeToolAction(step.name, step.summary)}{step.state === 'error' ? ' (failed)' : ''}
            </span>
          </li>
        {/each}
      </ul>
    </div>
  {/if}
</div>

<style>
  .iris-compare-step-failed {
    color: var(--err-ink);
  }
</style>
