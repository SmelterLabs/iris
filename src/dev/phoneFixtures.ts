/**
 * What the phone check adds to the sample data of Preview mode: the long names, the busy
 * session list and the states Preview mode has no sample for. Everything here is invented.
 */
import {
  PREVIEW_AGENTS,
  PREVIEW_HOSTS,
  PREVIEW_PROJECTS,
  SAMPLE_JOBS,
  SAMPLE_SESSIONS,
  hoursTo,
  type SampleSession,
} from '../lib/preview/fixtures';
import type { SubagentRosterRow } from '../lib/subagents';
import type { DeployStatus, RestartResumeState, SandboxConfig, UpdateCheckResult } from '../lib/types';

export const LONG_SESSION_ID = 'session-long-content';
export const LONG_WORD = 'incident-2026-03-09-eu-central-1-orders-replication-lag-postmortem-final-v2.md';

const FENCE = '```';

/** A drawing of 1600 x 900, so that a picture in a chat has a size to shrink from. */
export const SAMPLE_PICTURE = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#24304f"/><path d="M0 760 380 420l260 210 330-400 630 530v140H0z" fill="#7c8cff"/><circle cx="1240" cy="220" r="90" fill="#f5c26b"/></svg>',
)}`;

const LONG_SESSION: SampleSession = {
  id: LONG_SESSION_ID,
  agentId: 'agent-alpha',
  title: 'Investigate the intermittent replication lag between the primary and the reporting database in eu-central-1',
  cwd: '/workspace/customer-facing-analytics-dashboard',
  gitBranch: 'feature/replication-lag-investigation-and-alerting-thresholds',
  provider: 'anthropic',
  model: 'claude-fable-5-2',
  reasoningEffort: 'high',
  minutesAgo: 1,
  steps: [
    {
      user: `Read ${LONG_WORD} and https://status.example.test/incidents/2026/03/09/replication-lag-between-primary-and-reporting?region=eu-central-1&view=timeline#updates, then tell me what to change.`,
    },
    {
      assistant: 'I will read the write-up and the replication settings first.',
      reasoning: 'The lag grows only while the nightly export runs, so the export and the replica may be competing for the same disk.',
      tools: [
        { name: 'read_file', args: { path: `docs/incidents/${LONG_WORD}` }, result: '# Replication lag\n\n412 seconds at the peak.' },
        {
          name: 'terminal',
          args: { command: 'psql -h reporting.db.example.test -c "select now() - pg_last_xact_replay_timestamp() as lag" --no-align --tuples-only' },
          result: '00:06:52.113902',
        },
        {
          name: 'patch',
          args: { mode: 'replace', path: 'config/replication.yaml', old_string: 'max_lag_seconds: 900', new_string: 'max_lag_seconds: 120' },
          result: '{"ok": true, "path": "config/replication.yaml"}',
        },
      ],
    },
    {
      assistant: [
        '## What happened',
        '',
        `The export and the replica share one disk. The write-up is in \`docs/incidents/${LONG_WORD}\`, the settings are in \`config/replication.yaml\`.`,
        '',
        '| Time (UTC) | Lag in seconds | Export running | Disk queue | Alert sent to on-call |',
        '| --- | --- | --- | --- | --- |',
        '| 02:10 | 4 | no | 0.3 | no |',
        '| 02:25 | 190 | yes | 7.8 | no |',
        '| 02:40 | 412 | yes | 11.2 | yes, 23 minutes late |',
        '',
        `${FENCE}sql`,
        "SELECT client_addr, state, sent_lsn, replay_lsn, pg_wal_lsn_diff(sent_lsn, replay_lsn) AS bytes_behind FROM pg_stat_replication WHERE application_name = 'reporting' ORDER BY bytes_behind DESC;",
        FENCE,
        '',
        `${FENCE}text`,
        '┌───────────┐      ┌───────────┐',
        '│  Primary  │ ───→ │  Replica  │',
        '└───────────┘      └─────┬─────┘',
        '                         │',
        '                         ↓',
        '                   ┌───────────┐',
        '                   │  Reports  │',
        '                   └───────────┘',
        FENCE,
        '',
        `${FENCE}ts`,
        'export async function readLag(replica: Replica) {',
        '  // Seconds behind the primary',
        '  const lag = await replica.query("select lag()");',
        '  return lag ?? 0;',
        '}',
        FENCE,
        '',
        `${FENCE}mermaid`,
        'flowchart LR',
        '  A[Primary] --> B[Replica] --> C[Reports]',
        '  E[Nightly export] --> B',
        FENCE,
        '',
        '1. Move the export to its own volume.',
        '2. Alert at **120 seconds**, not 900.',
        '   - Page on-call only after five minutes.',
        '',
        '> The replica never lost data; it was only late.',
      ].join('\n'),
    },
  ],
};

/** Titles of the busy list. The first ones are as long as titles get. */
const BUSY_TITLES = [
  'Rewrite the onboarding emails so that every one of them names the next step and the person to ask',
  'Compare three background job libraries for the billing service, including their retry and dead-letter behaviour',
  'Untangle the date handling in the invoice export',
  'Accessibility pass on the checkout form',
  'Why does the image build take eleven minutes?',
  'Quarterly dependency upgrade',
  'Draft the interview questions for the platform role',
  'Move feature flags out of the environment file',
  'Explain the new caching headers',
  'Find unused translations',
  'Benchmark the search endpoint',
  'Set up preview deployments',
  'Clean up the test fixtures',
  'Sketch the notification settings page',
  'Investigate slow cold starts',
  'Review the retry policy',
  'Summarise the customer interviews',
  'Convert the changelog to the new format',
];

/** Add the long names and the busy list to the sample data, before the backend reads it. */
export function makeBusy(): void {
  PREVIEW_HOSTS.push(
    { id: 'host-lab', name: 'Research Lab Workstation (basement rack)', baseUrl: 'https://lab.example.test:8642', secretRef: 'iris:host:host-lab' },
  );
  PREVIEW_AGENTS.push(
    { id: 'agent-delta', hostId: 'host-local', profile: 'support', name: 'Customer Support Specialist', color: '#f472b6', defaultProject: null },
    { id: 'agent-epsilon', hostId: 'host-studio', profile: 'ops', name: 'Infrastructure & Release Operations', color: '#38bdf8', defaultProject: null },
    { id: 'agent-zeta', hostId: 'host-lab', profile: null, name: 'Vega', color: '#a3e635', defaultProject: null },
  );
  PREVIEW_PROJECTS.push(
    {
      id: 'analytics',
      name: 'Customer-Facing Analytics Dashboard (2026 redesign)',
      path: '/workspace/customer-facing-analytics-dashboard',
      defaultAgentId: 'agent-alpha',
    },
    { id: 'billing', name: 'Billing Service', path: '/workspace/billing-service', defaultAgentId: null },
  );
  const agents = PREVIEW_AGENTS.map((agent) => agent.id);
  const folders = PREVIEW_PROJECTS.map((project) => project.path);
  SAMPLE_SESSIONS.push(
    LONG_SESSION,
    ...BUSY_TITLES.map((title, index): SampleSession => ({
      id: `session-busy-${index}`,
      agentId: agents[index % agents.length],
      title,
      cwd: index % 6 === 5 ? null : folders[index % folders.length],
      gitBranch: index % 3 === 0 ? 'main' : null,
      provider: index % 2 ? 'openai' : 'anthropic',
      model: index % 2 ? 'gpt-6.2-sol' : 'claude-sonnet-5-5',
      reasoningEffort: null,
      minutesAgo: 70 + index * 190,
      unread: index % 5 === 0,
      steps: [{ user: title }, { assistant: 'Done. The short version is above; the details are in the folder.' }],
    })),
  );
  // Chats of the session connection; one stays marked as an older chat.
  for (const session of SAMPLE_SESSIONS) {
    if (session.id !== 'session-iso-dates') session.source ??= 'tui';
  }
  SAMPLE_JOBS.push({
    id: 'job-long',
    agentId: 'agent-epsilon',
    name: 'Check every certificate that expires within the next forty-five days and open a ticket for each',
    prompt: 'List the certificates that expire soon and open one ticket for each of them, with the owner and the renewal steps.',
    expr: '15 5 * * 1,3,5',
    enabled: true,
    nextInHours: hoursTo(1, 5, 15, [1, 3, 5]),
    lastHoursAgo: hoursTo(-1, 5, 15, [1, 3, 5]),
    lastStatus: 'ok',
  });
}

const SECOND = 1 / 1000;

/** Workers of the long session: one still at work, finished ones and a failed one. */
export function sampleWorkers(sessionId: unknown): SubagentRosterRow[] {
  if (sessionId !== LONG_SESSION_ID) return [];
  const now = Date.now() * SECOND;
  return [
    {
      subagentId: 'worker-1',
      goal: 'Check the replication settings of every region against the written baseline and list each deviation',
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      status: 'running',
      live: true,
      acceptingSteer: true,
      toolCount: 9,
      lastTool: 'read_file',
      inputTokens: 22_300,
      outputTokens: 640,
      startedAt: now - 95,
    },
    {
      subagentId: 'worker-2',
      goal: 'Find when the export was moved to the shared volume',
      model: 'gpt-6.2-sol',
      provider: 'openai',
      status: 'completed',
      toolCount: 6,
      inputTokens: 18_400,
      outputTokens: 2_150,
      durationSeconds: 48,
      startedAt: now - 180,
      endedAt: now - 132,
      summary: 'Moved on **4 February** in `config/export.yaml`; nobody was told.',
    },
    {
      subagentId: 'worker-3',
      goal: 'Search the issue tracker for earlier reports',
      model: 'gemini-4-neon',
      provider: 'google',
      status: 'failed',
      toolCount: 2,
      durationSeconds: 12,
      startedAt: now - 180,
      endedAt: now - 168,
      summary: 'The search tool returned an error three times in a row.',
    },
  ];
}

export function sampleWorkerTranscript(sessionId: unknown, subagentId: unknown) {
  const worker = sampleWorkers(sessionId).find((row) => row.subagentId === subagentId);
  const running = worker?.status === 'running';
  return {
    sessionId,
    subagentId,
    childSessionId: null,
    available: Boolean(worker),
    running,
    nextCursor: null,
    messages: worker
      ? [
          { id: 1, role: 'user', content: worker.goal },
          {
            id: 2,
            role: 'assistant',
            content: '',
            reasoning: 'Start with the region that raised the alert.',
            tool_calls: [{ id: 'step-1', function: { name: 'read_file', arguments: JSON.stringify({ path: 'config/replication.yaml' }) } }],
          },
          { id: 3, role: 'tool', tool_call_id: 'step-1', content: 'max_lag_seconds: 900' },
          { id: 4, role: 'assistant', content: worker.summary ?? 'The first region differs from the baseline in two settings.' },
        ]
      : [],
  };
}

export const SAMPLE_SANDBOXES: SandboxConfig[] = [
  { id: 'sandbox-1', name: 'Shared browser for checkout tests', url: 'https://sandbox.example.test/vnc' } as SandboxConfig,
];

export const GATEWAY_DOWN: Partial<DeployStatus> = {
  gatewayNeedsRestart: true,
  localGatewayOnline: false,
  localGatewayStatus: 'offline',
  activeRuns: 2,
  localGatewayHostId: 'host-local',
  localGatewayHostName: 'Local Gateway',
};

export const UPDATE_READY: Partial<UpdateCheckResult> = {
  currentVersion: '0.3.0',
  latestVersion: '0.4.0',
  latestSha: 'def5678',
  latestDate: '2026-03-09T00:00:00Z',
  commitsBehind: 12,
  updateAvailable: true,
  canApplyInApp: true,
  mode: 'git_rebuild',
  repoAvailable: true,
  gatewayRestartNeeded: true,
  pluginChanged: true,
  summary: 'Update available',
};

export function restartResume(): RestartResumeState {
  return {
    restartId: 'restart-1',
    capturedAtSecs: Math.floor(Date.now() / 1000) - 20,
    ttlSecs: 600,
    gatewayRestarted: true,
    restartedHostId: 'host-local',
    activeSession: null,
    sessions: [
      { agentId: 'agent-alpha', hostId: 'host-local', sessionId: LONG_SESSION_ID, status: 'running', state: 'resumed' },
      { agentId: 'agent-beta', hostId: 'host-local', sessionId: 'session-migration-guide', status: 'running', state: 'skipped', skipReason: 'newer_messages' },
    ],
    counts: { pending: 0, resuming: 0, resumed: 1, reattached: 0, skipped: 1, failed: 0 },
    settled: true,
  };
}
