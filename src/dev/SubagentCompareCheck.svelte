<script lang="ts">
  import SubagentCompareModal from '../lib/components/SubagentCompareModal.svelte';
  import type { SubagentApi, SubagentState } from '../lib/subagents';

  const params = new URLSearchParams(location.search);
  const count = Math.min(12, Math.max(1, Number(params.get('workers')) || 4));
  const earlierCount = Math.min(30, Math.max(0, Number(params.get('earlier')) || 0));
  const now = Date.now();

  function worker(id: string, fields: Partial<SubagentState>): SubagentState {
    return {
      subagentId: id,
      depth: 0,
      goal: 'Sub-agent task',
      status: 'completed',
      acceptingSteer: false,
      toolCount: 0,
      recentTools: [],
      filesRead: [],
      filesWritten: [],
      startedAt: now - 60_000,
      updatedAt: now,
      live: false,
      ...fields,
    };
  }

  /** Invented workers: one per tint and one per status. */
  const ROSTER: SubagentState[] = [
    worker('sub-1', {
      model: 'anthropic/claude-opus-5-5',
      provider: 'anthropic',
      goal: 'Review the retry policy of the sync module',
      durationSeconds: 48,
      toolCount: 6,
      inputTokens: 18_400,
      outputTokens: 2_150,
      summary:
        '## Verdict\n\nThe retry policy is **safe to ship** with one change.\n\n- Backoff is capped at 30 seconds.\n- The jitter is applied once per attempt.\n- `syncQueue` drops a job after five attempts without a log line.\n\n```ts\nconst delay = Math.min(30_000, base * 2 ** attempt);\n```\n\nAdd a warning when a job is dropped.',
    }),
    worker('sub-2', {
      model: 'openai/gpt-5.4',
      provider: 'openai',
      goal: 'Review the retry policy of the sync module',
      durationSeconds: 37,
      toolCount: 4,
      inputTokens: 15_900,
      outputTokens: 1_820,
      summary:
        '## Verdict\n\nShip it after **two fixes**.\n\n1. A dropped job is silent; log it.\n2. The cap of 30 seconds is not applied to the first retry.\n\nEverything else matches the written contract of `/workspace/demo-app/docs/sync.md`.',
    }),
    worker('sub-3', {
      model: 'gemini-4-neon',
      goal: 'Check the sync module against the interface contract',
      status: 'running',
      live: true,
      startedAt: now - 95_000,
      toolCount: 9,
      inputTokens: 22_300,
      outputTokens: 640,
      lastTool: 'read_file',
      lastToolPreview: '/workspace/demo-app/src/sync/queue.ts',
    }),
    worker('sub-4', {
      model: 'grok-4.7',
      goal: 'Look for contrary evidence in the issue tracker',
      status: 'failed',
      durationSeconds: 12,
      toolCount: 2,
      inputTokens: 4_100,
      outputTokens: 90,
      summary: 'The search tool returned an error three times in a row.',
    }),
    worker('sub-5', {
      model: 'big-pickle',
      provider: 'provider-alpha',
      goal: 'Run the integration suite',
      status: 'failed',
      durationSeconds: 4,
      summary: 'BLOCKED: no approval channel',
    }),
    worker('sub-6', {
      goal: 'Summarise the open questions',
      status: 'interrupted',
      durationSeconds: 21,
      toolCount: 1,
      summary: 'Stopped before the summary was written.',
    }),
  ];

  // Past the six of the roster, more of the running one, each with its own steps.
  const run = Array.from({ length: count }, (_, i) =>
    i < ROSTER.length ? ROSTER[i] : { ...ROSTER[2], subagentId: `sub-${i + 1}` },
  );
  const earlier = Array.from({ length: earlierCount }, (_, i) => ({
    ...ROSTER[i % 2],
    subagentId: `old-${i + 1}`,
    goal: `Earlier review ${i + 1}`,
    startedAt: now - (i + 2) * 3_600_000,
  }));
  let workers = $state<SubagentState[]>([...run, ...earlier]);

  // The running workers take a step every two seconds.
  const FILES = ['queue.ts', 'retry.ts', 'backoff.ts', 'client.ts', 'store.ts'];
  let step = 0;
  $effect(() => {
    const timer = setInterval(() => {
      step += 1;
      workers = workers.map((w, i) => {
        if (w.status !== 'running') return w;
        const preview = `/workspace/demo-app/src/sync/${FILES[(step + i) % FILES.length]}`;
        const at = Date.now();
        return {
          ...w,
          toolCount: w.toolCount + 1,
          lastTool: 'read_file',
          lastToolPreview: preview,
          lastThinking: 'The cap is set in one place, so the first retry should follow it as well.',
          recentTools: [...w.recentTools, { tool: 'read_file', preview, at }].slice(-30),
          updatedAt: at,
        };
      });
    }, 2000);
    return () => clearInterval(timer);
  });

  /** Reads per worker, for a check that only the columns near the view are read. */
  const readCounts: Record<string, number> = {};
  Object.assign(window, { compareReads: readCounts });

  /** A stand-in gateway: a long invented transcript, read a page at a time. */
  function rows(source: SubagentState) {
    const out: Array<Record<string, unknown>> = [{ id: 1, role: 'user', content: source.goal }];
    for (let i = 0; i < 24; i += 1) {
      out.push({
        id: 2 + i,
        role: 'assistant',
        content: `Step ${i + 1}: read /workspace/demo-app/src/sync/module-${i + 1}.ts and noted its retry handling.`,
      });
    }
    if (source.summary && source.status !== 'running') {
      out.push({ id: 999, role: 'assistant', content: source.summary });
    }
    return out;
  }

  const api: Pick<SubagentApi, 'getTranscript'> = {
    getTranscript: async (_agentId, sessionId, subagentId, _limit, cursor) => {
      readCounts[subagentId] = (readCounts[subagentId] ?? 0) + 1;
      const source = workers.find((w) => w.subagentId === subagentId)!;
      const all = rows(source);
      const split = Math.max(0, all.length - 8);
      const older = cursor === 'earlier';
      return {
        sessionId,
        subagentId,
        childSessionId: `child-${subagentId}`,
        available: true,
        running: source.status === 'running',
        nextCursor: older || split === 0 ? null : 'earlier',
        messages: (older ? all.slice(0, split) : all.slice(split)) as never,
      };
    },
  };

  let open = $state(true);
</script>

<!-- A busy chat behind the dialog, to judge the contrast of the glass over it. -->
<main class="min-h-screen p-8 text-sm iris-text">
  <div class="mx-auto max-w-3xl space-y-4">
    <button type="button" class="iris-control px-3 py-1.5 text-xs" data-check-open onclick={() => (open = true)}>
      Compare workers
    </button>
    {#each Array.from({ length: 14 }, (_, i) => i) as i (i)}
      <div class="iris-card rounded-xl p-4 {i % 3 === 0 ? 'ml-24 iris-tint-accent' : ''}">
        <p class="font-semibold iris-ink">Message {i + 1}</p>
        <p>
          The sync module retries a failed job with exponential backoff and jitter. Review
          <code>/workspace/demo-app/src/sync/queue.ts</code> and report every place where the
          written contract and the code differ, with the line and a suggested change.
        </p>
      </div>
    {/each}
  </div>
</main>

{#if open}
  <SubagentCompareModal
    agentId="agent-alpha"
    sessionId="sess-1"
    {workers}
    runIds={run.map((w) => w.subagentId)}
    nativeSupported={true}
    onClose={() => (open = false)}
    {api}
  />
{/if}
