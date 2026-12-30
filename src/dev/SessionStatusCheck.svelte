<script lang="ts">
  import SessionSidebar from '../lib/components/SessionSidebar.svelte';
  import type { SidebarSubagentSummary } from '../lib/sidebarActivity';
  import type {
    AgentConfig,
    GroupByDial,
    HostConfig,
    SessionDensity,
    SessionSummary,
  } from '../lib/types';

  const HOSTS: HostConfig[] = [
    { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  ];
  const AGENTS: AgentConfig[] = [
    { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'agent-alpha', color: '#c084fc', defaultProject: null },
    { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'agent-beta', color: '#f472b6', defaultProject: null },
    { id: 'agent-gamma', hostId: 'host-local', profile: 'gamma', name: 'agent-gamma', color: '#fbbf24', defaultProject: null },
  ];

  const now = Math.floor(Date.now() / 1000);
  let serial = 0;

  function make(
    title: string,
    agent: AgentConfig,
    projectName: string,
    ageSec: number,
    overrides: Partial<SessionSummary> = {},
  ): SessionSummary {
    serial += 1;
    return {
      id: `session-${serial}`,
      title,
      preview: '',
      hostId: agent.hostId,
      agentId: agent.id,
      agentName: agent.name,
      agentColor: agent.color,
      projectName,
      cwd: `/workspace/${projectName}`,
      gitBranch: null,
      model: 'provider-alpha/alpha-large',
      provider: 'provider-alpha',
      status: 'idle',
      pinned: false,
      archived: false,
      createdAt: now - ageSec - 600,
      updatedAt: now - ageSec,
      messageCount: 4,
      source: 'api_server',
      ...overrides,
    };
  }

  const [alpha, beta, gamma] = AGENTS;
  const SESSIONS: SessionSummary[] = [
    make('Deploy the pricing page', alpha, 'demo-app', 60, { status: 'needs_approval', gitBranch: 'main' }),
    make('Nightly backup check', gamma, 'ops', 1560, { status: 'error', failure: 'failed' }),
    make('Sync the staging database', beta, 'ops', 300, { status: 'error', failure: 'interrupted' }),
    make('Rename config keys', alpha, 'demo-app', 5, { status: 'running', activity: 'queued' }),
    make('Plan the onboarding flow', beta, 'demo-app', 5, { status: 'running', activity: 'thinking' }),
    make('Refactor invoice export', alpha, 'billing', 5, {
      status: 'running',
      activity: 'tool',
      activityTool: 'terminal',
      gitBranch: 'feat/export',
    }),
    make('Draft release notes for the next version of the desktop app', gamma, 'docs', 5, {
      status: 'running',
      activity: 'writing',
    }),
    make('Summarize supplier emails', beta, 'reports', 240, { unread: true }),
    make('Fix flaky login test', alpha, 'demo-app', 900, { unread: true, gitBranch: 'fix/login' }),
    make('Research map providers', beta, 'research', 3600),
    make('Set up lint rules', alpha, 'demo-app', 10_800),
    make('Weekly metrics rollup', gamma, 'reports', 86_400),
    // No project, and names too long for the pane: the detail line must still show every part.
    make('Tidy the scratch notes', beta, 'Unassigned', 7200, { cwd: null }),
    make('Compare vendor quotes', gamma, 'quarterly-vendor-comparison-workspace', 9000, {
      agentName: 'agent-gamma-long-running-research',
      gitBranch: 'feat/quotes',
    }),
    make('Old migration notes', gamma, 'docs', 400_000, { archived: true, status: 'archived' }),
  ];

  const SUBAGENT_SUMMARIES: Record<string, SidebarSubagentSummary> = {
    'session-6': {
      total: 4,
      models: [
        { name: 'Gemini 4 Neon', count: 3, tintId: 'gemini' },
        { name: 'Opus 5.6', count: 1, tintId: 'claude' },
      ],
    },
    'session-10': {
      total: 10,
      models: [{ name: 'Gemini 4 Neon', count: 10, tintId: 'gemini' }],
    },
    'session-11': {
      total: 1,
      models: [{ name: 'Gemini 4 Neon', count: 1, tintId: 'gemini' }],
    },
  };

  const DENSITIES: SessionDensity[] = ['comfortable', 'compact'];
  const GROUPINGS: GroupByDial[] = ['status', 'none', 'agent', 'project'];

  // `?group=project` opens the sheet in that grouping.
  const asked = new URLSearchParams(location.search).get('group') as GroupByDial | null;
  let groupBy = $state<GroupByDial>(asked && GROUPINGS.includes(asked) ? asked : 'status');
  // The thinking session starts out selected, to show the sweep on a selected row.
  let selectedKey = $state<string | null>(`${SESSIONS[4].agentId}:${SESSIONS[4].id}`);
  const noop = async () => {};
</script>

<div class="flex h-screen w-screen flex-col gap-3 p-4 iris-text">
  <header class="flex flex-wrap items-center gap-3 text-xs">
    <h1 class="text-sm font-semibold iris-ink">Session status symbols</h1>
    <span class="iris-dim">
      Every state, in both densities. Hover a row for its status line. Click a row to select it.
      Switch the system to reduced motion to check the still shapes.
    </span>
    <span class="ml-auto flex items-center gap-1">
      {#each GROUPINGS as option (option)}
        <button
          type="button"
          class="px-2.5 py-0.5 {groupBy === option ? 'iris-pill-active' : 'iris-pill'}"
          aria-pressed={groupBy === option}
          onclick={() => (groupBy = option)}
        >
          Group: {option}
        </button>
      {/each}
    </span>
  </header>

  <div class="flex min-h-0 flex-1 gap-4">
    {#each DENSITIES as density (density)}
      <section class="flex min-h-0 w-[320px] shrink-0 flex-col gap-1" data-density={density}>
        <h2 class="px-1 text-[11px] uppercase tracking-wide iris-dim">{density}</h2>
        <div class="flex min-h-0 flex-1">
          <SessionSidebar
            hosts={HOSTS}
            agents={AGENTS}
            projects={[]}
            sessions={SESSIONS}
            errors={[]}
            loading={false}
            selectedSessionKey={selectedKey}
            hostFilter={null}
            {groupBy}
            orderBy="status"
            orderDirection="desc"
            {density}
            projectOrder={[]}
            collapsedGroups={[]}
            subagentSummary={(s) => SUBAGENT_SUMMARIES[s.id] ?? null}
            onCollapsedGroupsChange={() => {}}
            onSelectSession={(s) => (selectedKey = `${s.agentId}:${s.id}`)}
            onNewSession={() => {}}
            onAddProject={noop}
            onRefresh={() => {}}
            onHostFilterChange={() => {}}
            onDialsChange={(next) => (groupBy = next.groupBy)}
            onProjectOrderChange={() => {}}
            onPinToggle={noop}
            onRename={noop}
            onFork={noop}
            onArchiveToggle={noop}
            onDelete={noop}
          />
        </div>
      </section>
    {/each}
  </div>
</div>
