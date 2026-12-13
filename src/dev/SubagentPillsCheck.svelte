<script lang="ts">
  import SubagentActivityGroup from '../lib/components/SubagentActivityGroup.svelte';
  import SubagentStage from '../lib/components/SubagentStage.svelte';
  import { subagentInspection } from '../lib/subagentInspection.svelte';
  import type { SubagentApi, SubagentState } from '../lib/subagents';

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
  let narrowStage = $state(false);
  let failing = $state(false);
  let stageWidth = $state(0);
  let lastEvent = $state('none yet');

  /** A stand-in gateway: an invented transcript for each worker, and steer and stop that only report. */
  const api: SubagentApi = {
    getTranscript: async (_agentId, sessionId, subagentId) => {
      if (failing) throw new Error('The gateway is not answering');
      const source = WORKERS.find((w) => w.subagentId === subagentId);
      const done = items.find((w) => w.subagentId === subagentId)?.status === 'completed';
      return {
        sessionId,
        subagentId,
        childSessionId: `child-${subagentId}`,
        available: true,
        running: !done,
        nextCursor: null,
        messages: [
          { id: 1, role: 'user', content: source?.goal ?? '', timestamp: 100 },
          {
            id: 2,
            role: 'assistant',
            content: '',
            reasoning: 'The first critique blurs two claims. Read it again, then check the pricing point against a second source.',
            timestamp: 101,
            tool_calls: [
              { id: 'c1', function: { name: 'read_file', arguments: '{"path":"/workspace/demo-app/notes/round-1.md"}' } },
            ],
          },
          { id: 3, role: 'tool', tool_call_id: 'c1', content: '{"output":"Loaded 214 words, 4 claims"}', timestamp: 101.2 },
          {
            id: 4,
            role: 'assistant',
            content: '',
            timestamp: 102,
            tool_calls: [
              { id: 'c2', function: { name: 'web_search', arguments: '{"query":"agent pricing metered hours"}' } },
            ],
          },
          ...(done
            ? [
                { id: 5, role: 'tool', tool_call_id: 'c2', content: '{"output":"5 results"}', timestamp: 103.4 },
                {
                  id: 6,
                  role: 'assistant',
                  content:
                    '**Pushback:** tight, checkpointed loops stay the default.\n\n**Concessions:**\n\n- Metered pricing is likely.\n- Small models take the routine calls.\n\n`round-2.md` has the full text.',
                  timestamp: 105,
                },
              ]
            : []),
        ],
      };
    },
    getTail: async (_agentId, _sessionId, subagentId) => ({
      subagentId,
      available: true,
      text: '$ searching: agent pricing metered hours\n  3 of 5 results read\n  drafting the second bullet…',
      truncated: false,
    }),
    steer: async (_agentId, _sessionId, subagentId, text) => {
      lastEvent = `steer ${subagentId}: ${text}`;
      return { status: 'queued', subagentId, text };
    },
    stop: async (_agentId, _sessionId, subagentId) => {
      lastEvent = `stop ${subagentId}`;
      return { found: true, subagentId };
    },
  };

  function build(source: (typeof WORKERS)[number], index: number): SubagentState {
    const live = mode === 'working' || (mode === 'mixed' && index % 2 === 0);
    const failed = !live && index >= 4;
    return {
      depth: 0,
      toolCount: 2,
      recentTools: source.lastTool
        ? [{ tool: source.lastTool, preview: source.lastToolPreview ?? '', at: started }]
        : [],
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

<main class="mx-auto flex min-h-screen max-w-7xl flex-col gap-5 p-6 text-sm iris-text">
  <header class="space-y-1">
    <h1 class="text-base font-semibold iris-ink">Sub-agent pills, the agent pane and the stream pane</h1>
    <p class="iris-muted">
      The workers a turn delegated to, as they appear under it in the chat and in the pane
      floating over it. Click a pill or a row to open that worker's stream on the right, again
      to close it, another to swap.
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
      <input type="checkbox" bind:checked={narrowStage} /> Narrow stage (agent pane tucks while a stream is open)
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={failing} /> Gateway not answering
    </label>
  </div>

  <!-- A stand-in for the chat stage: the pills in the transcript, the agent pane centred on
       its right edge and the stream pane down that edge. Set 0 workers, then some, to watch
       the agent pane slide out. -->
  <div
    class="relative overflow-hidden rounded-2xl p-5"
    style="height: 620px; {narrowStage ? 'max-width: 760px;' : ''} box-shadow: inset 0 0 0 1px var(--glass-hairline)"
    bind:clientWidth={stageWidth}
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
      inspected worker, whose stream opens down the right edge; a pill pulls a tucked pane
      back out.
    </p>
  </section>
    <SubagentStage
      roster={{ supported, items }}
      agentId="agent-alpha"
      sessionId="session-demo"
      {stageWidth}
      {api}
      onCompare={(left, right) => (lastEvent = `compare ${left} / ${right}`)}
      onRefresh={() => (lastEvent = 'roster refresh asked')}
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
