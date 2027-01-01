/**
 * Sample data for standalone Preview mode (see `backend.ts`). Everything here is invented:
 * the hosts answer nowhere, the agents run nothing and the folders do not exist. The data is
 * the same on every load; only the clock it is dated from moves, so the sessions always read
 * as recent.
 */
import type {
  AccountPoolSnapshot,
  AgentConfig,
  GatewayPendingApproval,
  HostConfig,
  IrisConfig,
  ModelOptionsResponse,
  PersistedMessage,
  ProjectConfig,
  ProviderAuthSnapshot,
  ProviderUsage,
  SkillInfo,
} from '../types';

export const PREVIEW_VERSION = '0.0.0-preview';
export const PREVIEW_CONFIG_PATH = 'Preview mode: sample data only, nothing is saved';

export const PREVIEW_HOSTS: HostConfig[] = [
  {
    id: 'host-local',
    name: 'Local Gateway',
    baseUrl: 'http://127.0.0.1:8642',
    secretRef: 'iris:host:host-local',
  },
  {
    id: 'host-studio',
    name: 'Studio Server',
    baseUrl: 'https://studio.example.test:8642',
    secretRef: 'iris:host:host-studio',
  },
];

export const PREVIEW_AGENTS: AgentConfig[] = [
  {
    id: 'agent-alpha',
    hostId: 'host-local',
    profile: null,
    name: 'Atlas',
    color: '#7c8cff',
    defaultProject: '/workspace/demo-app',
  },
  {
    id: 'agent-beta',
    hostId: 'host-local',
    profile: 'research',
    name: 'Juniper',
    color: '#34d399',
    defaultProject: null,
  },
  {
    id: 'agent-gamma',
    hostId: 'host-studio',
    profile: null,
    name: 'Orion',
    color: '#f59e0b',
    defaultProject: '/workspace/data-pipeline',
  },
];

export const PREVIEW_PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app', defaultAgentId: 'agent-alpha' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site', defaultAgentId: null },
  { id: 'data-pipeline', name: 'Data Pipeline', path: '/workspace/data-pipeline', defaultAgentId: 'agent-gamma' },
];

export function previewConfig(): IrisConfig {
  return {
    version: 1,
    hosts: PREVIEW_HOSTS.map((h) => ({ ...h })),
    agents: PREVIEW_AGENTS.map((a) => ({ ...a })),
    projects: PREVIEW_PROJECTS.map((p) => ({ ...p })),
    sandboxes: [],
    ui: {
      groupBy: 'project',
      orderBy: 'updated',
      orderDirection: 'desc',
      density: 'comfortable',
      projectOrder: [],
      chatWidth: 'comfortable',
      activityDetail: 'compact',
      sidebarWidth: 320,
      sidebarCollapsed: false,
      collapsedGroups: [],
      chatTextSize: 100,
      sidebarTextSize: 100,
      appTextSize: 100,
      menuTransparency: 'glass',
      theme: 'dusk',
      autoResumeAfterRestart: true,
      favoriteModels: [{ provider: 'anthropic', model: 'claude-fable-5-2' }],
      savedRequests: [
        { id: 'request-week', text: 'Summarize what changed this week' },
        {
          id: 'request-tests',
          text: 'Check for failing tests and explain them.\nDo not change any code yet.',
          name: 'Check for failing tests',
          projectPath: '/workspace/demo-app',
        },
        { id: 'request-notes', text: 'Draft the release notes', projectPath: '/workspace/demo-app' },
      ],
      projectPins: [
        ['pin-migration', 'src/migration-2.0.md', 'agent-alpha', 'Atlas', 0] as const,
        ['pin-readme', 'README.md', 'agent-beta', 'Juniper', 4] as const,
        // Not among the sample files: a pinned document that is gone.
        ['pin-launch', 'docs/launch-brief.md', 'agent-alpha', 'Atlas', 9] as const,
      ].map(([id, file, agentId, agentName, daysAgo]) => ({
        id,
        projectPath: '/workspace/demo-app',
        path: `/workspace/demo-app/${file}`,
        agentId,
        agentName,
        pinnedAt: Math.floor(Date.now() / 1000) - daysAgo * 86_400,
      })),
    },
    agentSettings: {
      global: {
        defaultModel: null,
        fallbackModels: [],
        subagentModel: null,
        computerUse: {
          enabled: true,
          model: { provider: 'openai', model: 'gpt-6.1-terra' },
          reasoningEffort: 'medium',
          includeBuiltinTools: true,
          mcpServers: [],
          extraTools: [],
          exitTools: [],
          activation: 'second_call',
        },
      },
      agents: [
        {
          hostId: 'host-local',
          agentId: 'agent-alpha',
          defaultModel: null,
          fallbackModels: null,
          subagentModel: null,
          computerUse: {
            enabled: true,
            model: { provider: 'openai', model: 'gpt-6.1-terra' },
            reasoningEffort: 'low',
            includeBuiltinTools: true,
            mcpServers: ['browser-tools', 'desktop-control'],
            extraTools: ['capture_viewport'],
            exitTools: ['release_desktop'],
            activation: 'second_call',
          },
        },
      ],
    },
  };
}

// --- Sessions and transcripts -----------------------------------------------------------

export interface SampleToolCall {
  name: string;
  args: Record<string, unknown>;
  result: string;
}

/** One step of a sample transcript; `tool` or `tools` adds tool calls and results to a reply. */
export type SampleStep =
  | { user: string }
  | {
      assistant: string;
      reasoning?: string;
      tool?: SampleToolCall;
      tools?: SampleToolCall[];
    };

export interface SampleSession {
  id: string;
  agentId: string;
  title: string;
  /** Null for a session without a folder. */
  cwd: string | null;
  gitBranch: string | null;
  provider: string;
  model: string;
  reasoningEffort: string | null;
  pinned?: boolean;
  archived?: boolean;
  /** Minutes before load time the session was last active. */
  minutesAgo: number;
  /** Listed as unread on a fresh load. */
  unread?: boolean;
  /** Where the session came from; a chat sent from Iris when left out. */
  source?: string;
  steps: SampleStep[];
}

const FENCE = '```';

/**
 * Hours from now to the nearest `hour:minute` on one of `days` (0 is Sunday), after it (1)
 * or before it (-1), so the sample jobs run when their schedule says.
 */
export function hoursTo(direction: 1 | -1, hour: number, minute: number, days = [0, 1, 2, 3, 4, 5, 6]): number {
  const now = Date.now();
  const at = new Date(now);
  // Some seconds past, so that the time spent loading never shows as the minute before.
  at.setHours(hour, minute, 20, 0);
  while ((at.getTime() - now) * direction <= 0 || !days.includes(at.getDay())) {
    at.setDate(at.getDate() + direction);
  }
  return Math.abs(at.getTime() - now) / 3_600_000;
}

const WORKDAYS = [1, 2, 3, 4, 5];
const LAST_AUDIT = hoursTo(-1, 9, 0, WORKDAYS);
const LAST_INGEST_CHECK = hoursTo(-1, 6, 30);
const LAST_LINK_SWEEP = hoursTo(-1, 7, 0, [1]);

export const SAMPLE_SESSIONS: SampleSession[] = [
  {
    id: 'session-dark-mode',
    agentId: 'agent-alpha',
    title: 'Add a dark mode toggle to settings',
    cwd: '/workspace/demo-app',
    gitBranch: 'feature/dark-mode',
    provider: 'anthropic',
    model: 'claude-fable-5-2',
    reasoningEffort: 'high',
    pinned: true,
    minutesAgo: 6,
    steps: [
      {
        user: 'The settings page needs a dark mode toggle. It should follow the system setting until the user picks one, and the choice has to survive a reload.',
      },
      {
        assistant: 'I will look at how the theme is applied today before changing anything.',
        reasoning:
          'The toggle needs three states (system, light, dark), not two, or "follow the system" is lost after the first click.',
        tool: {
          name: 'read_file',
          args: { path: 'src/theme.ts' },
          result:
            "export const theme = { mode: 'light' };\n\nexport function applyTheme() {\n  document.documentElement.dataset.theme = theme.mode;\n}\n",
        },
      },
      {
        assistant: 'I will update `src/theme.ts` and add the new toggle component.',
        tools: [
          {
            name: 'patch',
            args: {
              mode: 'replace',
              path: 'src/theme.ts',
              old_string: "export const theme = { mode: 'light' };",
              new_string: "export type ThemeChoice = 'system' | 'light' | 'dark';",
            },
            result: '{"ok": true, "path": "src/theme.ts"}',
          },
          {
            name: 'write_file',
            args: {
              path: 'src/settings/ThemeToggle.tsx',
              content: "import { saveTheme, type ThemeChoice } from '../theme';\n",
            },
            result: '{"ok": true, "path": "src/settings/ThemeToggle.tsx"}',
          },
        ],
      },
      {
        assistant: [
          'The theme is a constant today, so there is nothing to persist yet. I changed three things:',
          '',
          '1. **`src/theme.ts`** keeps the choice in `localStorage` and falls back to the system setting.',
          '2. **`src/settings/ThemeToggle.tsx`** is a new three-way control: System, Light, Dark.',
          '3. **`README.md`** documents the new setting.',
          '',
          'The core of it:',
          '',
          `${FENCE}ts`,
          "export type ThemeChoice = 'system' | 'light' | 'dark';",
          '',
          "const STORAGE_KEY = 'demo-app.theme';",
          '',
          'export function resolveTheme(choice: ThemeChoice): "light" | "dark" {',
          "  if (choice !== 'system') return choice;",
          "  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';",
          '}',
          '',
          'export function saveTheme(choice: ThemeChoice): void {',
          '  localStorage.setItem(STORAGE_KEY, choice);',
          '  document.documentElement.dataset.theme = resolveTheme(choice);',
          '}',
          FENCE,
          '',
          'While the choice is **System**, the page also listens for the system setting changing, so it switches at sunset without a reload.',
        ].join('\n'),
      },
      { user: 'Good. Does the first paint flash white for someone who chose dark?' },
      {
        assistant: [
          'It did. The theme was applied after the bundle loaded, which is one frame too late. I moved the lookup into a small inline script in `index.html` that runs before the first paint:',
          '',
          `${FENCE}html`,
          '<script>',
          "  const choice = localStorage.getItem('demo-app.theme') ?? 'system';",
          "  const dark = choice === 'dark' ||",
          "    (choice === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);",
          "  document.documentElement.dataset.theme = dark ? 'dark' : 'light';",
          '</script>',
          FENCE,
          '',
          '| Case | Before | After |',
          '| --- | --- | --- |',
          '| Dark chosen, reload | White flash | Dark from the first frame |',
          '| System, dark OS | White flash | Dark from the first frame |',
          '| Light chosen | Correct | Correct |',
          '',
          'All 14 theme tests pass, including two new ones for the stored choice.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-flaky-checkout',
    agentId: 'agent-alpha',
    title: 'Fix the flaky checkout test',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    provider: 'anthropic',
    model: 'claude-fable-5-2',
    reasoningEffort: 'medium',
    minutesAgo: 95,
    steps: [
      { user: '`tests/checkout.spec.ts` fails about one run in ten on CI. Find out why.' },
      {
        assistant: 'I ran the test in a loop to catch a failure instead of guessing.',
        tool: {
          name: 'terminal',
          args: { command: 'for i in $(seq 1 40); do pnpm vitest run tests/checkout.spec.ts || break; done' },
          result:
            'run 1..27 passed\nrun 28 FAILED\n  AssertionError: expected total to be 42.50, received 40.00\n    at tests/checkout.spec.ts:61:25',
        },
      },
      {
        assistant: [
          'It failed on run 28. The total was read before the discount request had answered: the test waits for the cart, not for the price.',
          '',
          `${FENCE}diff`,
          '- await screen.findByTestId("cart");',
          '- expect(total()).toBe(42.5);',
          '+ await waitFor(() => expect(total()).toBe(42.5));',
          FENCE,
          '',
          'With that change the test passed 200 times in a row. The product code is not at fault; only the test was racing.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-iso-dates',
    agentId: 'agent-alpha',
    title: 'Regex for ISO dates',
    cwd: null,
    gitBranch: null,
    provider: 'openai',
    model: 'gpt-6.2-sol',
    reasoningEffort: null,
    minutesAgo: 60 * 26,
    steps: [
      { user: 'Give me a regex that matches an ISO 8601 calendar date like 2026-03-09.' },
      {
        assistant: [
          'This matches the shape and keeps the month and day in range:',
          '',
          `${FENCE}regex`,
          '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$',
          FENCE,
          '',
          'It still accepts dates that do not exist, such as `2026-02-30`. A regex is the wrong tool for that part: parse the match and compare it with the date you get back.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-migration-guide',
    agentId: 'agent-beta',
    title: 'Draft the 2.0 migration guide',
    cwd: '/workspace/docs-site',
    gitBranch: 'docs/migration-2.0',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    reasoningEffort: 'medium',
    minutesAgo: 34,
    steps: [
      {
        user: 'Draft a migration guide for 2.0. Readers are on 1.x and mostly care about what breaks.',
      },
      {
        assistant: [
          'I put the breaking changes first and kept everything optional for the end. Here is the outline with the first section written:',
          '',
          '## Before you upgrade',
          '',
          '- Upgrade to **1.9** first. It prints a warning for every call that 2.0 removes.',
          '- Node 20 or later is required.',
          '',
          '## What breaks',
          '',
          '1. `createClient(url, key)` takes one options object: `createClient({ url, key })`.',
          '2. Callbacks are gone. Every method returns a promise.',
          '3. The `legacy` export was removed.',
          '',
          `${FENCE}js`,
          '// 1.x',
          'client.fetch("orders", (err, rows) => { /* ... */ });',
          '',
          '// 2.0',
          'const rows = await client.fetch("orders");',
          FENCE,
          '',
          '> A codemod covers changes 1 and 2: `npx demo-codemod v2 ./src`.',
          '',
          'Still to write: the configuration changes and the troubleshooting list.',
        ].join('\n'),
      },
      { user: 'Add a short troubleshooting list.' },
      {
        assistant: 'I saved the updated guide draft.',
        tool: {
          name: 'write_file',
          args: {
            path: 'src/migration-2.0.md',
            content: '# Migrating to 2.0\n',
          },
          result: '{"ok": true, "path": "src/migration-2.0.md"}',
        },
      },
      {
        assistant: [
          '## Troubleshooting',
          '',
          '- **`TypeError: callback is not a function`**: a 1.x call was missed. Search for `, (err,`.',
          '- **`Unknown option "key"`**: the client is still created with two arguments.',
          '- **Tests hang**: an unawaited promise. Turn on `no-floating-promises` in the linter.',
          '',
          'The draft is in `src/migration-2.0.md`.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-csv-libraries',
    agentId: 'agent-beta',
    title: 'Compare CSV parsing libraries',
    cwd: '/workspace/data-pipeline',
    gitBranch: 'main',
    provider: 'google',
    model: 'gemini-4-neon',
    reasoningEffort: 'low',
    minutesAgo: 190,
    unread: true,
    steps: [
      { user: 'We parse 2 GB CSV exports nightly. Compare three parsing options for that size.' },
      {
        assistant: [
          'I measured all three on a 2 GB export with 14 columns.',
          '',
          '| Option | Time | Peak memory | Streams |',
          '| --- | --- | --- | --- |',
          '| Built-in `csv` module | 61 s | 90 MB | Yes |',
          '| Columnar reader | 9 s | 2.4 GB | No |',
          '| Columnar reader, batched | 11 s | 310 MB | Yes |',
          '',
          'The batched columnar reader is the one to use: nearly the fastest, and its memory stays flat as the files grow.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-ingest-triage',
    agentId: 'agent-gamma',
    title: 'Nightly ingest failure triage',
    cwd: '/workspace/data-pipeline',
    gitBranch: 'main',
    provider: 'anthropic',
    model: 'claude-fable-5-2',
    reasoningEffort: 'high',
    minutesAgo: 12,
    steps: [
      { user: 'Last night’s ingest stopped at 02:14. What happened?' },
      {
        assistant: 'I checked the run log first.',
        tool: {
          name: 'terminal',
          args: { command: 'tail -n 6 logs/ingest.log' },
          result:
            '02:13:58 batch 412 ok (50000 rows)\n02:14:03 batch 413 ok (50000 rows)\n02:14:09 batch 414 FAILED: value too long for column "region" (max 32)\n02:14:09 run aborted, 20,650,000 rows committed',
        },
      },
      {
        assistant: [
          'One row in batch 414 has a `region` value of 47 characters and the column allows 32. The run stops on the first bad batch, so the remaining 86 batches never ran.',
          '',
          'Two things to decide:',
          '',
          '- **Tonight:** widen the column to 64 and re-run from batch 414. Nothing committed has to be redone.',
          '- **Later:** send rows that fail validation to a reject table, so one bad row cannot stop a night’s ingest.',
          '',
          `${FENCE}sql`,
          'ALTER TABLE ingest.events ALTER COLUMN region TYPE varchar(64);',
          FENCE,
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-release-notes',
    agentId: 'agent-gamma',
    title: 'Summarise release notes for the newsletter',
    cwd: '/workspace/docs-site',
    gitBranch: 'main',
    provider: 'openai',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'medium',
    minutesAgo: 60 * 49,
    steps: [
      { user: 'Turn the 2.0 release notes into three sentences for the newsletter.' },
      {
        assistant:
          'Version 2.0 replaces callbacks with promises throughout and creates the client from a single options object. A codemod converts most 1.x code by itself, and version 1.9 warns about everything that will change. The release needs Node 20 or later.',
      },
    ],
  },
  {
    id: 'session-websocket-spike',
    agentId: 'agent-alpha',
    title: 'Spike: websocket prototype',
    cwd: '/workspace/demo-app',
    gitBranch: 'spike/websocket',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    reasoningEffort: null,
    archived: true,
    minutesAgo: 60 * 24 * 9,
    steps: [
      { user: 'Can the live order list use a websocket instead of polling every five seconds?' },
      {
        assistant:
          'Yes, and the prototype on `spike/websocket` does. It cut requests by 96% in the test session, but it needs a reconnect path before it can ship: a dropped connection currently leaves the list frozen with no sign that it is stale.',
      },
    ],
  },
  // The chats the last runs of the sample jobs left behind.
  {
    id: 'session-run-dependency-audit',
    agentId: 'agent-alpha',
    title: 'Morning dependency audit',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    provider: 'anthropic',
    model: 'claude-fable-5-2',
    reasoningEffort: null,
    source: 'cron',
    minutesAgo: Math.round(60 * LAST_AUDIT),
    steps: [
      { user: 'Check the Demo App dependencies for security advisories and summarise anything new.' },
      {
        assistant: [
          '**No new security advisories.** Two packages have minor updates.',
          '',
          '- `vite` 8.4.1 to 8.4.2: a fix for file watching.',
          '- `vitest` 5.1.2 to 5.1.3: a fix for coverage of empty files.',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'session-run-ingest-check',
    agentId: 'agent-gamma',
    title: 'Nightly ingest check',
    cwd: '/workspace/data-pipeline',
    gitBranch: 'main',
    provider: 'anthropic',
    model: 'claude-fable-5-2',
    reasoningEffort: null,
    source: 'cron',
    minutesAgo: Math.round(60 * LAST_INGEST_CHECK),
    steps: [
      { user: 'Read the ingest log of the last night and report failed batches with their cause.' },
      {
        assistant: 'I will read the log of the last run.',
        tool: {
          name: 'terminal',
          args: { command: 'tail -n 200 /workspace/data-pipeline/logs/ingest.log' },
          result: 'tail: cannot open "/workspace/data-pipeline/logs/ingest.log": No such file or directory',
        },
      },
      { assistant: 'The log is not where the job expects it, so I could not check the batches.' },
    ],
  },
  {
    id: 'session-run-link-sweep',
    agentId: 'agent-beta',
    title: 'Weekly docs link sweep',
    cwd: '/workspace/docs-site',
    gitBranch: 'main',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    reasoningEffort: null,
    source: 'cron',
    minutesAgo: Math.round(60 * LAST_LINK_SWEEP),
    steps: [
      { user: 'Follow every link on the Docs Site and list the ones that no longer answer.' },
      {
        assistant: [
          '3 broken links found.',
          '',
          '1. `guide/setup` links to a removed page of the old site.',
          '2. `guide/deploy` links to a sample that was renamed.',
          '3. `reference/client` links to an anchor that no longer exists.',
        ].join('\n'),
      },
    ],
  },
];

/** The stored rows of a sample transcript, dated to end `endsAt` (epoch seconds). */
export function sampleMessages(session: SampleSession, endsAt: number): PersistedMessage[] {
  const rows: PersistedMessage[] = [];
  let id = 1;
  const push = (row: PersistedMessage) => {
    rows.push({ ...row, id, session_id: session.id });
    id += 1;
  };
  session.steps.forEach((step, index) => {
    if ('user' in step) {
      push({ role: 'user', content: step.user });
      return;
    }
    const stepTools = step.tools ?? (step.tool ? [step.tool] : []);
    if (stepTools.length > 0) {
      const toolCalls = stepTools.map((tool, toolIdx) => ({
        id: `${session.id}-call-${index}-${toolIdx}`,
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.args) },
      }));
      push({
        role: 'assistant',
        content: step.assistant,
        reasoning: step.reasoning ?? null,
        tool_calls: toolCalls,
        finish_reason: 'tool_calls',
      });
      stepTools.forEach((tool, toolIdx) => {
        push({
          role: 'tool',
          tool_call_id: toolCalls[toolIdx].id,
          tool_name: tool.name,
          content: tool.result,
        });
      });
      return;
    }
    push({
      role: 'assistant',
      content: step.assistant,
      reasoning: step.reasoning ?? null,
      finish_reason: 'stop',
    });
  });
  // Rows are spaced 40 seconds apart and end at the session's last activity.
  return rows.map((row, index) => ({ ...row, timestamp: endsAt - (rows.length - 1 - index) * 40 }));
}

// --- Replies to messages sent in Preview mode ---------------------------------------------

/** The scripted answers a sent message gets, used in turn. `{prompt}` is the message. */
export const SAMPLE_REPLIES: string[] = [
  [
    'This is **Preview mode**, so no agent read that. Iris is showing sample data and this reply is scripted.',
    '',
    'You wrote:',
    '',
    '> {prompt}',
    '',
    'A real reply streams in the same way, and can carry code:',
    '',
    `${FENCE}ts`,
    'export function greet(name: string): string {',
    '  return `Hello, ${name}!`;',
    '}',
    FENCE,
    '',
    'Connect Iris to a gateway to talk to a real agent.',
  ].join('\n'),
  [
    'Another scripted reply, this time with a list and a table, so their layout can be checked:',
    '',
    '1. Messages you send here are kept in memory only.',
    '2. Reloading the page restores the sample sessions.',
    '3. Nothing reaches a configuration file or a gateway.',
    '',
    '| Area | In Preview mode |',
    '| --- | --- |',
    '| Sessions | Sample transcripts, editable in memory |',
    '| Scheduled jobs | Sample jobs that never run |',
    '| Settings | Applied until the page reloads |',
  ].join('\n'),
  'A short scripted reply. Preview mode answers every message from a small fixed set, whatever you ask.',
];

export const SAMPLE_REPLY_TOOL = {
  name: 'search_files',
  args: { query: 'preview' },
  result: 'src/lib/preview/fixtures.ts\nsrc/lib/preview/backend.ts',
};

// --- Models, skills, providers ------------------------------------------------------------

export function previewModelOptions(): ModelOptionsResponse {
  return {
    provider: 'anthropic',
    model: 'claude-fable-5-2',
    providers: [
      {
        slug: 'anthropic',
        name: 'Anthropic',
        isCurrent: true,
        isUserDefined: false,
        authenticated: true,
        models: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
        featuredModels: ['claude-fable-5-2', 'claude-sonnet-5-5'],
        capabilities: {
          'claude-fable-5-2': { reasoning: true, reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          'claude-opus-5-5': { reasoning: true, reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          'claude-sonnet-5-5': { reasoning: true, reasoning_efforts: ['low', 'medium', 'high'] },
          'claude-haiku-5-5': { reasoning: false },
        },
        authType: 'oauth_device_code',
        totalModels: 4,
      },
      {
        slug: 'openai',
        name: 'OpenAI',
        isCurrent: false,
        isUserDefined: false,
        authenticated: true,
        models: ['gpt-6.2-sol', 'gpt-6.1-terra'],
        featuredModels: ['gpt-6.2-sol'],
        capabilities: {
          'gpt-6.2-sol': { fast: true, reasoning: true, reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh'] },
          'gpt-6.1-terra': { reasoning: true, reasoning_efforts: ['low', 'medium', 'high'] },
        },
        authType: 'api_key',
        keyEnv: 'OPENAI_API_KEY',
        totalModels: 2,
      },
      {
        slug: 'google',
        name: 'Google',
        isCurrent: false,
        isUserDefined: false,
        authenticated: true,
        models: ['gemini-4-neon'],
        featuredModels: ['gemini-4-neon'],
        capabilities: {
          'gemini-4-neon': { reasoning: true, reasoning_efforts: ['low', 'medium', 'high'] },
        },
        authType: 'api_key',
        keyEnv: 'GEMINI_API_KEY',
        totalModels: 1,
      },
      {
        slug: 'xai',
        name: 'xAI',
        isCurrent: false,
        isUserDefined: false,
        authenticated: false,
        models: [],
        featuredModels: [],
        authType: 'api_key',
        keyEnv: 'XAI_API_KEY',
        warning: 'Set XAI_API_KEY on the gateway to use this provider.',
        totalModels: 0,
      },
    ],
  };
}

export function previewAccountUsage(nowMs = Date.now()): ProviderUsage[] {
  const inHours = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();
  const window = (label: string, usedPercent: number, hours: number) => ({
    label, usedPercent, resetsAt: inHours(hours), scope: 'account',
  });
  return [
    {
      provider: 'anthropic',
      name: 'Anthropic',
      accounts: [
        {
          id: 'sample-main', label: 'Main', state: 'ready', resetsAt: null, asOf: null,
          windows: [window('Current session', 38, 3), window('Current week', 55, 70)],
        },
        { id: 'sample-spare', label: 'Spare', state: 'limited', resetsAt: inHours(5), asOf: null, windows: [] },
      ],
    },
    {
      provider: 'openai',
      name: 'OpenAI',
      accounts: [
        { id: '', label: '', state: 'ready', resetsAt: null, asOf: null, windows: [window('Weekly', 84, 40)] },
      ],
    },
  ];
}

export const PREVIEW_SKILLS: SkillInfo[] = [
  { name: 'code-review', description: 'Review a diff for bugs and unclear code.', category: 'engineering' },
  { name: 'release-notes', description: 'Write release notes from merged changes.', category: 'writing' },
  { name: 'triage', description: 'Sort a failure into cause, impact and next step.', category: 'operations' },
];

export function previewProviderAuth(): ProviderAuthSnapshot {
  const row = (
    id: string,
    name: string,
    flow: 'device_code' | 'api_key',
    keyEnv: string | null,
    loggedIn: boolean,
  ) => ({
    id,
    name,
    authType: flow === 'api_key' ? 'api_key' : 'oauth_device_code',
    flow,
    accountCard: flow === 'device_code',
    keyEnv,
    cliCommand: null,
    docsUrl: null,
    canDeviceLogin: false,
    canSetApiKey: false,
    loggedIn,
    sourceLabel: loggedIn ? 'Sample sign-in' : null,
    expiresAt: null,
    hasRefreshToken: null,
    error: null,
  });
  return {
    bridgeAvailable: true,
    deviceLogin: false,
    apiKeyWrite: false,
    providers: [
      row('anthropic', 'Anthropic', 'device_code', null, true),
      row('openai', 'OpenAI', 'api_key', 'OPENAI_API_KEY', true),
      row('google', 'Google', 'api_key', 'GEMINI_API_KEY', true),
      row('xai', 'xAI', 'api_key', 'XAI_API_KEY', false),
    ],
  };
}

export function previewAccountPool(agentId: string, hostName: string): AccountPoolSnapshot {
  return {
    bridgeAvailable: true,
    agentId,
    hostName,
    providers: [
      {
        provider: 'anthropic',
        name: 'Anthropic',
        accounts: [
          {
            id: 'account-team',
            label: 'Team account',
            authType: 'oauth',
            priority: 0,
            active: true,
            status: 'ready',
            statusDetail: null,
            requestCount: 128,
          },
          {
            id: 'account-backup',
            label: 'Backup account',
            authType: 'oauth',
            priority: 1,
            active: false,
            status: 'cooldown',
            statusDetail: 'Rate limited; ready again in 12 minutes.',
            requestCount: 41,
          },
        ],
      },
    ],
  };
}

// --- Scheduled jobs -------------------------------------------------------------------------

export interface SampleJob {
  id: string;
  agentId: string;
  name: string;
  prompt: string;
  expr: string;
  enabled: boolean;
  /** Hours from load time to the next run; null for a paused job. */
  nextInHours: number | null;
  lastHoursAgo: number | null;
  /** The chat an agent created the job from (its session id), when it was. */
  originSessionId?: string;
  /** The chat its last run left behind. */
  runSessionId?: string;
  lastStatus?: string;
  lastError?: string;
  /** A run is in progress. */
  running?: boolean;
}

/** Approvals two chats wait on, as a gateway lists them for turns started outside this window. */
export const SAMPLE_APPROVALS: GatewayPendingApproval[] = [
  {
    agentId: 'agent-alpha',
    hostId: 'host-local',
    sessionId: 'session-flaky-checkout',
    runId: null,
    requestId: 'sample-approval-build',
    executionGeneration: 1,
    tool: 'terminal',
    command: 'rm -rf build/',
    description: null,
    reason: null,
    choices: ['once', 'session', 'deny'],
  },
  {
    agentId: 'agent-gamma',
    hostId: 'host-studio',
    sessionId: 'session-ingest-triage',
    runId: null,
    requestId: 'sample-approval-retry',
    executionGeneration: 1,
    tool: 'terminal',
    command: 'python retry_batch.py --batch 414',
    description: null,
    reason: null,
    choices: ['once', 'session', 'deny'],
  },
];

export const SAMPLE_JOBS: SampleJob[] = [
  {
    id: 'job-dependency-audit',
    agentId: 'agent-alpha',
    name: 'Morning dependency audit',
    prompt: 'Check the Demo App dependencies for security advisories and summarise anything new.',
    expr: '0 9 * * 1-5',
    enabled: true,
    nextInHours: hoursTo(1, 9, 0, WORKDAYS),
    lastHoursAgo: LAST_AUDIT,
    lastStatus: 'ok',
    runSessionId: 'session-run-dependency-audit',
  },
  {
    id: 'job-ingest-check',
    agentId: 'agent-gamma',
    name: 'Nightly ingest check',
    prompt: 'Read the ingest log of the last night and report failed batches with their cause.',
    expr: '30 6 * * *',
    enabled: true,
    nextInHours: hoursTo(1, 6, 30),
    lastHoursAgo: LAST_INGEST_CHECK,
    originSessionId: 'session-ingest-triage',
    lastStatus: 'error',
    lastError: 'Ingest log not found at /workspace/data-pipeline/logs/ingest.log',
    runSessionId: 'session-run-ingest-check',
  },
  {
    id: 'job-csv-bench-1',
    agentId: 'agent-beta',
    name: 'CSV benchmark: large files',
    prompt: 'Run the parsing benchmark on the large sample files and record the timings.',
    expr: 'once in 2h',
    enabled: true,
    nextInHours: 2.5,
    lastHoursAgo: null,
    originSessionId: 'session-csv-libraries',
  },
  {
    id: 'job-csv-bench-2',
    agentId: 'agent-beta',
    name: 'CSV benchmark: malformed rows',
    prompt: 'Feed each library the malformed sample rows and note how each one fails.',
    expr: 'once in 30m',
    enabled: true,
    nextInHours: 5,
    lastHoursAgo: 0.1,
    originSessionId: 'session-csv-libraries',
    lastStatus: 'ok',
    running: true,
  },
  {
    id: 'job-link-sweep',
    agentId: 'agent-beta',
    name: 'Weekly docs link sweep',
    prompt: 'Follow every link on the Docs Site and list the ones that no longer answer.',
    expr: '0 7 * * 1',
    enabled: false,
    nextInHours: null,
    lastHoursAgo: LAST_LINK_SWEEP,
    lastStatus: 'ok',
    runSessionId: 'session-run-link-sweep',
  },
];

// --- Background tasks -------------------------------------------------------------------------

export interface SampleBackgroundTask {
  id: string;
  agentId: string;
  sessionId: string;
  command: string;
  cwd: string;
  pid: number;
  status: 'running' | 'exited' | 'killed';
  /** Minutes before load time the task was started. */
  startedMinutesAgo: number;
  /** A finished task: how long it ran and how it ended. */
  ranForSecs?: number;
  exitCode?: number;
  /** False for a task the sample gateway cannot suspend. */
  canPause: boolean;
  /** What the task had printed at load time. */
  output: string[];
  /** Lines a running task keeps printing, one every few seconds, in a loop. */
  ticker?: string[];
}

/** Seconds between two lines of a running sample task. */
export const SAMPLE_TASK_TICK_SECS = 3;

/** The host whose agents report that background tasks are not available, as a remote host does. */
export const SAMPLE_TASKS_UNSUPPORTED_HOST = 'host-studio';

export const SAMPLE_BACKGROUND_TASKS: SampleBackgroundTask[] = [
  {
    id: 'proc_devserver001',
    agentId: 'agent-alpha',
    sessionId: 'session-dark-mode',
    command: 'pnpm run dev --port 5173',
    cwd: '/workspace/demo-app',
    pid: 48210,
    status: 'running',
    startedMinutesAgo: 42,
    canPause: true,
    output: [
      '> demo-app@0.4.0 dev',
      '> vite --port 5173',
      '',
      '  VITE ready in 412 ms',
      '  Local:   http://localhost:5173/',
      'hmr update /src/settings/ThemeToggle.tsx',
    ],
    ticker: [
      'hmr update /src/settings/ThemeToggle.tsx',
      'hmr update /src/theme/tokens.css',
      'page reload src/main.tsx',
    ],
  },
  {
    id: 'proc_checkout0002',
    agentId: 'agent-alpha',
    sessionId: 'session-flaky-checkout',
    command: 'pnpm exec playwright test checkout --repeat-each 40 --reporter line',
    cwd: '/workspace/demo-app',
    pid: 48977,
    status: 'running',
    startedMinutesAgo: 6,
    canPause: true,
    output: [
      'Running 40 tests using 2 workers',
      '  ok  checkout › pays with a saved card (2.1s)',
      '  ok  checkout › pays with a saved card (1.9s)',
      '  x   checkout › pays with a saved card (30.0s)',
      '      Timeout 30000ms exceeded waiting for the order number',
    ],
    ticker: [
      '  ok  checkout › pays with a saved card (2.0s)',
      '  ok  checkout › pays with a saved card (2.2s)',
      '  ok  checkout › pays with a saved card (1.8s)',
      '  x   checkout › pays with a saved card (30.0s)',
    ],
  },
  {
    id: 'proc_docsbuild003',
    agentId: 'agent-beta',
    sessionId: 'session-migration-guide',
    command: 'python -m http.server 8000 --directory build/html',
    cwd: '/workspace/docs-site',
    pid: 51302,
    status: 'running',
    startedMinutesAgo: 95,
    canPause: false,
    output: [
      'Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...',
      '127.0.0.1 - - "GET /guides/migration.html HTTP/1.1" 200 -',
    ],
    ticker: ['127.0.0.1 - - "GET /guides/migration.html HTTP/1.1" 304 -'],
  },
  {
    id: 'proc_benchmark004',
    agentId: 'agent-beta',
    sessionId: 'session-csv-libraries',
    command: 'python bench/parse_csv.py --rows 1000000 --libraries all',
    cwd: '/workspace/data-pipeline',
    pid: 50114,
    status: 'exited',
    startedMinutesAgo: 18,
    ranForSecs: 214,
    exitCode: 0,
    canPause: false,
    output: [
      'library-a   1,000,000 rows   3.82 s',
      'library-b   1,000,000 rows   1.47 s',
      'library-c   1,000,000 rows   0.96 s',
      'wrote bench/results.json',
    ],
  },
  {
    id: 'proc_typecheck005',
    agentId: 'agent-alpha',
    sessionId: 'session-websocket-spike',
    command: 'pnpm exec tsc --noEmit --watch',
    cwd: '/workspace/demo-app',
    pid: 47730,
    status: 'exited',
    startedMinutesAgo: 27,
    ranForSecs: 38,
    exitCode: 2,
    canPause: false,
    output: [
      "src/realtime/socket.ts(41,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      'Found 1 error.',
    ],
  },
];

// --- Files of the sample folders --------------------------------------------------------------

/** Files below every sample project folder, by path relative to it. */
export const SAMPLE_FILES: Record<string, string> = {
  'README.md': [
    '# Sample project',
    '',
    'This folder exists only in Preview mode. Its files are part of the sample data.',
    '',
    '## Settings',
    '',
    '- **Theme**: System, Light or Dark. The choice is kept across reloads.',
  ].join('\n'),
  'package.json': JSON.stringify(
    { name: 'sample-project', version: '1.4.0', scripts: { dev: 'vite', test: 'vitest run' } },
    null,
    2,
  ),
  'src/main.ts': "import { applyTheme } from './theme';\n\napplyTheme();\n",
  'src/theme.ts': [
    "export type ThemeChoice = 'system' | 'light' | 'dark';",
    '',
    "const STORAGE_KEY = 'demo-app.theme';",
    '',
    'export function resolveTheme(choice: ThemeChoice): "light" | "dark" {',
    "  if (choice !== 'system') return choice;",
    "  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';",
    '}',
    '',
  ].join('\n'),
  'src/settings/ThemeToggle.tsx': [
    "import { saveTheme, type ThemeChoice } from '../theme';",
    '',
    "const CHOICES: ThemeChoice[] = ['system', 'light', 'dark'];",
    '',
    'export function ThemeToggle() {',
    '  return CHOICES.map((choice) => (',
    '    <button key={choice} onClick={() => saveTheme(choice)}>{choice}</button>',
    '  ));',
    '}',
    '',
  ].join('\n'),
  'src/migration-2.0.md': [
    '# Migrating to 2.0',
    '',
    'Upgrade to 1.9 first to see deprecation warnings for every removed API.',
    '',
    '## Breaking changes',
    '',
    '- `createClient({ url, key })` replaces positional arguments.',
    '- All client methods now return promises.',
    '',
  ].join('\n'),
  'tests/checkout.spec.ts': [
    "import { expect, it } from 'vitest';",
    '',
    "it('applies the discount to the total', async () => {",
    '  await waitFor(() => expect(total()).toBe(42.5));',
    '});',
    '',
  ].join('\n'),
};

/** Uncommitted changes the Changes tab shows for every sample project folder. */
export const SAMPLE_CHANGES = [
  {
    path: 'src/theme.ts',
    kind: 'modified' as const,
    added: 9,
    deleted: 2,
    diff: [
      'diff --git a/src/theme.ts b/src/theme.ts',
      '--- a/src/theme.ts',
      '+++ b/src/theme.ts',
      '@@ -1,5 +1,12 @@',
      "-export const theme = { mode: 'light' };",
      "+export type ThemeChoice = 'system' | 'light' | 'dark';",
      '+',
      "+const STORAGE_KEY = 'demo-app.theme';",
      ' ',
      '-export function applyTheme() {',
      '+export function resolveTheme(choice: ThemeChoice): "light" | "dark" {',
      "+  if (choice !== 'system') return choice;",
      "+  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';",
      '+}',
      '',
    ].join('\n'),
  },
  {
    path: 'README.md',
    kind: 'modified' as const,
    added: 4,
    deleted: 0,
    diff: [
      'diff --git a/README.md b/README.md',
      '--- a/README.md',
      '+++ b/README.md',
      '@@ -3,3 +3,7 @@',
      ' This folder exists only in Preview mode. Its files are part of the sample data.',
      '+',
      '+## Settings',
      '+',
      '+- **Theme**: System, Light or Dark. The choice is kept across reloads.',
      '',
    ].join('\n'),
  },
  {
    path: 'src/main.ts',
    kind: 'modified' as const,
    added: 2,
    deleted: 1,
    diff: [
      'diff --git a/src/main.ts b/src/main.ts',
      '--- a/src/main.ts',
      '+++ b/src/main.ts',
      '@@ -1,3 +1,4 @@',
      "-import { applyTheme } from './theme';",
      "+import { resolveTheme } from './theme';",
      ' ',
      '+document.documentElement.dataset.theme = resolveTheme("system");',
      '',
    ].join('\n'),
  },
  {
    path: 'src/settings/ThemeToggle.tsx',
    kind: 'untracked' as const,
    added: 10,
    deleted: 0,
    diff: [
      'diff --git a/src/settings/ThemeToggle.tsx b/src/settings/ThemeToggle.tsx',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/settings/ThemeToggle.tsx',
      '@@ -0,0 +1,10 @@',
      "+import { saveTheme, type ThemeChoice } from '../theme';",
      '+',
      "+const CHOICES: ThemeChoice[] = ['system', 'light', 'dark'];",
      '+',
      '+export function ThemeToggle() {',
      '+  return CHOICES.map((choice) => (',
      '+    <button key={choice} onClick={() => saveTheme(choice)}>{choice}</button>',
      '+  ));',
      '+}',
      '',
    ].join('\n'),
  },
];
