<script lang="ts">
  import SubagentActivityGroup from '../lib/components/SubagentActivityGroup.svelte';
  import AgentsTab from '../lib/components/AgentsTab.svelte';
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
  let backgroundTasks = $state(false);
  let narrowStage = $state(false);
  let failing = $state(false);
  /** A long run: many steps, read a page at a time, with a new step every two seconds. */
  let longRun = $state(false);
  let longSteps = $state(26);
  const LONG_TOOLS = ['read_file', 'read_file', 'search_files', 'terminal'];
  const longTool = (i: number) => LONG_TOOLS[i % LONG_TOOLS.length];
  const longTarget = (i: number) => `/workspace/demo-app/src/module-${i}.ts`;

  $effect(() => {
    if (!longRun || mode === 'returned') return;
    const timer = setInterval(() => (longSteps += 1), 2000);
    return () => clearInterval(timer);
  });

  /** The rows of the long run: the task, then a call and its result for every finished step. */
  function longRows(source: (typeof WORKERS)[number] | undefined, done: boolean) {
    const rows: Array<Record<string, unknown>> = [{ id: 1, role: 'user', content: source?.goal ?? '', timestamp: 100 }];
    for (let i = 1; i <= longSteps; i += 1) {
      rows.push({
        id: i * 10,
        role: 'assistant',
        content: '',
        reasoning: i === longSteps ? `Step ${i}: following the imports of module ${i}.` : undefined,
        timestamp: 100 + i * 2,
        tool_calls: [{ id: `long-${i}`, function: { name: longTool(i), arguments: JSON.stringify({ path: longTarget(i) }) } }],
      });
      // The newest call of a running worker has not answered yet.
      if (done || i < longSteps) {
        rows.push({
          id: i * 10 + 1,
          role: 'tool',
          tool_call_id: `long-${i}`,
          content: JSON.stringify({ output: `module ${i}: ${40 + i} lines, ${i % 5} findings` }),
          timestamp: 100 + i * 2 + 0.4 + (i % 4) * 0.3,
        });
      }
    }
    if (done) {
      rows.push({
        id: 99_999,
        role: 'assistant',
        content: `**Audit finished.** ${longSteps} modules read.\n\n- No unbounded retries.\n- Two modules share a timer.`,
        timestamp: 100 + longSteps * 2 + 3,
      });
    }
    return rows;
  }

  let lastEvent = $state('none yet');

  /** A stand-in gateway: an invented transcript for each worker, and steer and stop that only report. */
  const api: SubagentApi = {
    getTranscript: async (_agentId, sessionId, subagentId, _limit, _cursor) => {
      if (failing) throw new Error('The gateway is not answering');
      const source = stageItems.find((w) => w.subagentId === subagentId);
      const done = !stageItems.find((w) => w.subagentId === subagentId)?.live;
      if (longRun) {
        // The newest 30 rows first; the cursor reads everything before them.
        const rows = longRows(source, done);
        const split = Math.max(0, rows.length - 30);
        const older = _cursor === 'earlier';
        return {
          sessionId,
          subagentId,
          childSessionId: `child-${subagentId}`,
          available: true,
          running: !done,
          nextCursor: older || split === 0 ? null : 'earlier',
          messages: (older ? rows.slice(0, split) : rows.slice(split)) as never,
        };
      }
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
    continue: async (_agentId, _sessionId, subagentId, text) => {
      lastEvent = `continue ${subagentId}: ${text}`;
      return { status: 'dispatched', subagentId, delegationId: 'del-check', text };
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
      ...(longRun
        ? {
            toolCount: longSteps,
            lastTool: longTool(longSteps),
            lastToolPreview: longTarget(longSteps),
            recentTools: [longSteps - 2, longSteps - 1, longSteps]
              .filter((i) => i > 0)
              .map((i) => ({ tool: longTool(i), preview: longTarget(i), at: started + i })),
          }
        : {}),
      status: live ? (index === 5 ? 'queued' : 'running') : failed ? (index === 4 ? 'failed' : 'interrupted') : 'completed',
      live,
      acceptingSteer: live,
      summary: live ? undefined : source.summary,
      durationSeconds: live ? undefined : source.durationSeconds,
      startedAt: started - index * 3000,
      updatedAt: started + (longRun ? longSteps : 0),
    };
  }

  const items = $derived(WORKERS.slice(0, count).map(build));

  /** Finished workers of two older turns, for the agent pane's **Earlier in this chat**. */
  let earlierRuns = $state(false);
  const EARLIER: SubagentState[] = [0, 1, 2, 3, 4].map((index) => ({
    depth: 0,
    toolCount: 3 + index,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    acceptingSteer: false,
    live: false,
    ...WORKERS[index],
    subagentId: `earlier-${index + 1}`,
    delegationId: index < 3 ? 'del-earlier-1' : 'del-earlier-2',
    status: index === 4 ? 'failed' : 'completed',
    startedAt: started - (index < 3 ? 1_800_000 : 900_000),
    updatedAt: started - 600_000,
  }));
  const stageItems = $derived(earlierRuns && items.length > 0 ? [...EARLIER, ...items] : items);
</script>

<main class="mx-auto flex min-h-screen max-w-7xl flex-col gap-5 p-6 text-sm iris-text">
  <header class="space-y-1">
    <h1 class="text-base font-semibold iris-ink">Sub-agent pills, floating lists and Agents</h1>
    <p class="iris-muted">
      Select a pill or worker to inspect it at the top of Agents. Enable Background tasks
      and select a command in the floating list to see its output below the workers.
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
      <input type="checkbox" bind:checked={backgroundTasks} /> Background tasks
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={narrowStage} /> Narrow stage
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={failing} /> Gateway not answering
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={longRun} data-long-run /> Long run (a step every 2 s)
    </label>
    <label class="flex items-center gap-1.5">
      <input type="checkbox" bind:checked={earlierRuns} data-earlier-runs /> Earlier runs (agent pane)
    </label>
  </div>

  <div class="grid grid-cols-[minmax(0,1fr)_390px] gap-3">
  <div
    class="relative overflow-hidden rounded-2xl p-5"
    style="height: 620px; {narrowStage ? 'max-width: 760px;' : ''} box-shadow: inset 0 0 0 1px var(--glass-hairline)"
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
      onCompare={(id) => (lastEvent = `compare ${id ?? 'the current run'}`)}
    />
    <p class="leading-relaxed iris-muted">
      The agent pane on the right lists the same workers. Its rows and these pills share one
      inspected worker, whose stream opens in Agents. A pill pulls a tucked pane
      back out.
    </p>
  </section>
    {#key backgroundTasks}
      <SubagentStage
        roster={{ supported, items: stageItems }}
        agentId="agent-alpha"
        sessionId={backgroundTasks ? 'session-dark-mode' : 'session-demo'}
        onCompare={(id) => (lastEvent = `compare ${id ?? 'the current run'}`)}
      />
    {/key}
  </div>
  <aside class="iris-card-subtle h-[620px] overflow-hidden rounded-xl">
    <AgentsTab active {api} context={{
      session: {
        agentId: 'agent-alpha', id: backgroundTasks ? 'session-dark-mode' : 'session-demo',
        agentName: 'Alpha', agentColor: '#38bdf8', hostId: 'host-local',
        title: 'Demo', preview: '', projectName: 'Demo', cwd: null, gitBranch: null,
        model: null, provider: null, status: 'idle', pinned: false, archived: false,
        createdAt: started, updatedAt: started, messageCount: 2,
      },
      subagents: { supported, items: stageItems },
      onCompareSubagents: (id) => (lastEvent = `compare ${id ?? 'the current run'}`),
      onRefreshSubagents: () => (lastEvent = 'roster refresh asked'),
    }} />
  </aside>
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
