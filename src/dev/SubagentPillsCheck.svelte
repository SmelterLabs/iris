<script lang="ts">
  import AgentWorkingPane from '../lib/components/AgentWorkingPane.svelte';
  import SubagentActivityGroup from '../lib/components/SubagentActivityGroup.svelte';
  import { subagentInspection } from '../lib/subagentInspection.svelte';
  import type { SubagentState } from '../lib/subagents';

  type Mode = 'working' | 'mixed' | 'returned';

  const started = Date.now();

  /** Invented workers, one per tint, with the raw text a gateway can send. */
  const WORKERS: Array<Partial<SubagentState> & { subagentId: string; goal: string }> = [
    {
      subagentId: 'sub-1',
      model: 'gemini-4-neon',
      goal: 'Subagent: CONTEXT: #88 Round 2 rebuttal and a joint conclusion',
      lastThinking: '**Weighing** the metered-pricing point…',
      summary: '**Pushback:** tight checkpointed loops stay the default.',
      durationSeconds: 17,
    },
    {
      subagentId: 'sub-2',
      model: 'anthropic/claude-opus-5-5',
      provider: 'anthropic',
      goal: 'TASK: Draft the three-bullet verdict',
      lastTool: 'read_file',
      lastToolPreview: '/workspace/demo-app/notes/round-1.md',
      summary: 'Verification is the constraint.',
      durationSeconds: 7,
    },
    {
      subagentId: 'sub-3',
      model: 'gpt-6.2-sol',
      goal: 'Stress-test the governance timeline',
      lastTool: 'web_search',
      lastToolPreview: 'enterprise agent sandbox governance benchmarks and audit logs',
      summary: 'Scoped tokens and sandboxes gate the rollout.',
      durationSeconds: 11,
    },
    {
      subagentId: 'sub-4',
      model: 'grok-4.7',
      goal: 'Surface contrarian developer sentiment',
      lastThinking: 'Clustering recurring complaints…',
      summary: 'Review bandwidth is the ceiling.',
      durationSeconds: 9,
    },
    {
      subagentId: 'sub-5',
      model: 'big-pickle',
      provider: 'provider-alpha',
      goal: 'Check the fallback tint',
      summary: 'BLOCKED: no approval channel',
      durationSeconds: 4,
    },
    { subagentId: 'sub-6', goal: 'A worker that reported no model', durationSeconds: 3 },
  ];

  let count = $state(2);
  let mode = $state<Mode>('working');
  let supported = $state(true);
  let narrow = $state(false);
  let autoTuck = $state(false);
  let reserve = $state(false);
  let lastEvent = $state('none yet');

  function build(source: (typeof WORKERS)[number], index: number): SubagentState {
    const live = mode === 'working' || (mode === 'mixed' && index % 2 === 0);
    const failed = !live && index >= 4;
    return {
      depth: 0,
      toolCount: 2,
      recentTools: [],
      filesRead: [],
      filesWritten: [],
      delegationId: 'del-1',
      ...source,
      status: live ? (index === 5 ? 'queued' : 'running') : failed ? (index === 4 ? 'failed' : 'interrupted') : 'completed',
      live,
      acceptingSteer: live,
      summary: live ? undefined : source.summary,
      durationSeconds: live ? undefined : source.durationSeconds,
      startedAt: started - index * 3000,
      updatedAt: started,
    };
  }

  const items = $derived(WORKERS.slice(0, count).map(build));
</script>

<main class="mx-auto flex min-h-screen max-w-4xl flex-col gap-5 p-6 text-sm iris-text">
  <header class="space-y-1">
    <h1 class="text-base font-semibold iris-ink">Sub-agent pills and the agent pane</h1>
    <p class="iris-muted">
      The workers a turn delegated to, as they appear under it in the chat and in the pane
      floating over it. Click a pill or a row to inspect it, again to stop, another to swap.
    </p>
  </header>

  <div class="flex flex-wrap items-center gap-2">
    {#each [0, 1, 2, 4, 6] as n (n)}
      <button
        type="button"
        class="iris-control px-2.5 py-1 {count === n ? 'iris-control-active' : ''}"
        onclick={() => (count = n)}
      >
        {n} {n === 1 ? 'worker' : 'workers'}
      </button>
    {/each}
    <span class="iris-dim">·</span>
    {#each ['working', 'mixed', 'returned'] as const as m (m)}
      <button
        type="button"
        class="iris-control px-2.5 py-1 capitalize {mode === m ? 'iris-control-active' : ''}"
        data-mode={m}
        onclick={() => (mode = m)}
      >
        {m}
      </button>
    {/each}
    <span class="iris-dim">·</span>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={supported} /> Native session connection
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={narrow} /> Narrow column
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={autoTuck} /> Narrow stage (pane tucks itself)
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={reserve} /> Reserve 382px right of the pane
    </label>
  </div>

  <!-- A stand-in for the chat stage: the pills in the transcript, the agent pane over its
       top right. Set 0 workers, then some, to watch the pane slide out. -->
  <div
    class="relative overflow-hidden rounded-2xl p-5"
    style="min-height: 460px; box-shadow: inset 0 0 0 1px var(--glass-hairline)"
    data-stage
  >
  <section class="space-y-3" style={narrow ? 'max-width: 340px' : 'max-width: 460px'}>
    <div class="iris-card-subtle rounded-2xl px-4 py-3 leading-relaxed">
      I have dispatched the models in parallel to critique the forecast and cross-examine each
      other's strongest claims.
    </div>
    <SubagentActivityGroup
      roster={{ supported, items }}
      onInspect={(id) => (lastEvent = id ?? 'cleared')}
      onCompare={(left, right) => (lastEvent = `compare ${left} / ${right}`)}
    />
    <p class="leading-relaxed iris-muted">
      The agent pane on the right lists the same workers. Its rows and these pills share one
      inspected worker; a pill pulls a tucked pane back out.
    </p>
  </section>
    <AgentWorkingPane
      roster={{ supported, items }}
      shift={reserve ? 382 : 0}
      {autoTuck}
      onInspect={(id) => (lastEvent = id ?? 'cleared')}
      onCompare={(left, right) => (lastEvent = `compare ${left} / ${right}`)}
    />
  </div>

  <section class="space-y-3">
    <h2 class="text-xs font-semibold uppercase tracking-wider iris-dim">
      A second turn in the same chat shares the inspected worker
    </h2>
    <SubagentActivityGroup
      roster={{ supported: true, items: items.slice(0, 2) }}
      onInspect={(id) => (lastEvent = id ?? 'cleared')}
    />
  </section>

  <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs iris-muted">
    <dt>Inspected</dt>
    <dd data-inspected-readout>{subagentInspection.inspectedId ?? 'none'}</dd>
    <dt>Last event</dt>
    <dd>{lastEvent}</dd>
  </dl>
  <div>
    <button type="button" class="iris-control px-2.5 py-1" onclick={() => subagentInspection.clear()}>
      Clear from outside
    </button>
  </div>
</main>
