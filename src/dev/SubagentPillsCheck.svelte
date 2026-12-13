<script lang="ts">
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
    <h1 class="text-base font-semibold iris-ink">Sub-agent pills</h1>
    <p class="iris-muted">
      The workers a turn delegated to, as they appear under it in the chat. Click a pill to
      inspect it, again to stop, another to swap.
    </p>
  </header>

  <div class="flex flex-wrap items-center gap-2">
    {#each [2, 4, 6] as n (n)}
      <button
        type="button"
        class="iris-control px-2.5 py-1 {count === n ? 'iris-control-active' : ''}"
        onclick={() => (count = n)}
      >
        {n} workers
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
  </div>

  <section class="space-y-3" style={narrow ? 'max-width: 340px' : ''}>
    <div class="iris-card-subtle rounded-2xl px-4 py-3 leading-relaxed">
      I have dispatched the models in parallel to critique the forecast and cross-examine each
      other's strongest claims.
    </div>
    <SubagentActivityGroup
      roster={{ supported, items }}
      onInspect={(id) => (lastEvent = id ?? 'cleared')}
      onCompare={(left, right) => (lastEvent = `compare ${left} / ${right}`)}
    />
  </section>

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
