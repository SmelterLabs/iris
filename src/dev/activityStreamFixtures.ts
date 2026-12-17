import type { PersistedMessage, SessionSummary } from '../lib/types';

/** Invented session, transcript and scripted runs for the activity stream check. */
export const CHECK_SESSION: SessionSummary = {
  id: 'session-demo',
  title: 'Demo session for the activity stream check',
  preview: '',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Agent Alpha',
  agentColor: '#6366f1',
  projectName: 'demo-app',
  cwd: '/workspace/demo-app',
  gitBranch: 'main',
  model: 'alpha-large',
  provider: 'provider-alpha',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1_767_225_600,
  updatedAt: 1_767_225_600,
  messageCount: 67,
  source: 'api_server',
};

function call(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

const T0 = 1_767_225_600;

/** Files read by the long stored turn; one line each, so the turn is taller than the cap. */
const STORED_LONG_PATHS = Array.from(
  { length: 24 },
  (_, i) => `/workspace/demo-app/src/module-${String(i + 1).padStart(2, '0')}.ts`,
);
/** Ids of the messages after the long stored turn (ids rise through the transcript). */
const STORED_ID_SHIFT = 60;

/** Stored messages the check starts with: every shape the transcript has to handle. */
export function initialMessages(): PersistedMessage[] {
  return [
    {
      id: 1,
      role: 'user',
      // Model mentions: known models are drawn as pills, the unknown route stays text.
      content:
        'What does the demo app do? Ask @model:google/gemini-3-pro, @model:anthropic/claude-opus-5-5,\n' +
        '@model:openai/gpt-5.4 and @model:xai/grok-4 if you are unsure (not @model:fast).',
      timestamp: T0,
    },
    {
      id: 2,
      role: 'assistant',
      content: 'It is a small calculator library with a command line front end.',
      timestamp: T0 + 3,
    },

    { id: 3, role: 'user', content: 'The test for `sum` fails. Find out why and fix it.', timestamp: T0 + 60 },
    {
      id: 4,
      role: 'assistant',
      content: '',
      reasoning:
        'The user reports a failing test for sum. I should run the test suite first to see the actual failure, then read the implementation.\nLikely an operator mistake.',
      tool_calls: [call('h-1', 'terminal', { command: 'cd /workspace/demo-app && npm test' })],
      finish_reason: 'tool_calls',
      timestamp: T0 + 64,
    },
    {
      id: 5,
      role: 'tool',
      tool_call_id: 'h-1',
      tool_name: 'terminal',
      content: JSON.stringify({
        output: 'FAIL src/sum.test.ts\n  expected 5, received -1\n\n1 failed, 7 passed',
        exit_code: 1,
        cwd: '/workspace/demo-app',
      }),
      timestamp: T0 + 71,
    },
    {
      id: 6,
      role: 'assistant',
      content: '',
      tool_calls: [
        call('h-2', 'read_file', { path: '/workspace/demo-app/src/sum.ts' }),
        call('h-3', 'search_files', { pattern: 'sum\\(', path: '/workspace/demo-app/src' }),
      ],
      finish_reason: 'tool_calls',
      timestamp: T0 + 74,
    },
    {
      id: 7,
      role: 'tool',
      tool_call_id: 'h-2',
      tool_name: 'read_file',
      content: JSON.stringify({ content: '1|export const sum = (a: number, b: number) => a - b;' }),
      timestamp: T0 + 74.4,
    },
    {
      id: 8,
      role: 'tool',
      tool_call_id: 'h-3',
      tool_name: 'search_files',
      content: JSON.stringify({ total_count: 3, matches: ['src/sum.ts:1', 'src/cli.ts:12', 'src/sum.test.ts:4'] }),
      timestamp: T0 + 75.1,
    },
    {
      id: 9,
      role: 'assistant',
      content: 'The implementation subtracts instead of adding. Patching it and running the tests again.',
      tool_calls: [
        call('h-4', 'patch', { path: '/workspace/demo-app/src/sum.ts', old_text: 'a - b', new_text: 'a + b' }),
      ],
      finish_reason: 'tool_calls',
      timestamp: T0 + 80,
    },
    {
      id: 10,
      role: 'tool',
      tool_call_id: 'h-4',
      tool_name: 'patch',
      content: JSON.stringify({ success: true, replaced: 1 }),
      timestamp: T0 + 80.6,
    },
    { id: 11, role: 'user', content: 'Also add a test for negative numbers.', display_kind: 'steer', timestamp: T0 + 82 },
    {
      id: 12,
      role: 'assistant',
      content: '',
      tool_calls: [call('h-5', 'terminal', { command: 'cd /workspace/demo-app && npm test' })],
      finish_reason: 'tool_calls',
      timestamp: T0 + 90,
    },
    {
      id: 13,
      role: 'tool',
      tool_call_id: 'h-5',
      tool_name: 'terminal',
      content: JSON.stringify({ output: '9 passed', exit_code: 0, cwd: '/workspace/demo-app' }),
      timestamp: T0 + 98,
    },
    {
      id: 14,
      role: 'assistant',
      content:
        'Fixed. `sum` used `-` where it needed `+`.\n\n- Changed `src/sum.ts`\n- Added a test for negative numbers\n- All 9 tests pass',
      finish_reason: 'stop',
      timestamp: T0 + 103,
    },

    // A stored turn with more lines than the activity window shows at once.
    { id: 20, role: 'user', content: 'Check every module for unused exports.', timestamp: T0 + 150 },
    ...STORED_LONG_PATHS.flatMap((path, i): PersistedMessage[] => [
      {
        id: 21 + i * 2,
        role: 'assistant',
        content: '',
        tool_calls: [call(`hl-${i}`, i === 6 ? 'terminal' : 'read_file', i === 6 ? { command: `npx ts-prune ${path}` } : { path })],
        finish_reason: 'tool_calls',
        timestamp: T0 + 152 + i * 2,
      },
      {
        id: 22 + i * 2,
        role: 'tool',
        tool_call_id: `hl-${i}`,
        tool_name: i === 6 ? 'terminal' : 'read_file',
        content:
          i === 6
            ? JSON.stringify({ output: '', error: 'ts-prune: command not found', exit_code: 127 })
            : JSON.stringify({ content: `1|export const part${i + 1} = ${i + 1};` }),
        timestamp: T0 + 153 + i * 2,
      },
    ]),
    {
      id: 21 + STORED_LONG_PATHS.length * 2,
      role: 'assistant',
      content: 'No unused exports in the 24 modules. The pruning tool is not installed, so I read each file.',
      finish_reason: 'stop',
      timestamp: T0 + 152 + STORED_LONG_PATHS.length * 2,
    },

    { id: 15 + STORED_ID_SHIFT, role: 'user', content: 'Publish the package.', timestamp: T0 + 300 },
    {
      id: 16 + STORED_ID_SHIFT,
      role: 'assistant',
      content: '',
      tool_calls: [call('h-6', 'terminal', { command: 'cd /workspace/demo-app && npm publish --dry-run' })],
      finish_reason: 'tool_calls',
      timestamp: T0 + 303,
    },
    {
      id: 17 + STORED_ID_SHIFT,
      role: 'tool',
      tool_call_id: 'h-6',
      tool_name: 'terminal',
      content: JSON.stringify({ output: 'npm notice package: demo-app@1.0.1', exit_code: 0 }),
      timestamp: T0 + 309,
    },
    {
      id: 18 + STORED_ID_SHIFT,
      role: 'assistant',
      content: 'Your request was not processed. Send it again if you still want me to carry it out.',
      display_kind: 'failed_turn',
      timestamp: T0 + 312,
    },
  ];
}

export interface ScriptTool {
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown> | string;
  /** How long the tool appears to run, in milliseconds. */
  ms: number;
  error?: boolean;
  /** Ask for the user's approval before the tool runs. */
  approval?: boolean;
}

/** One model response of a scripted run: optional reasoning and text, then tool calls. */
export interface ScriptStep {
  reasoning?: string;
  /** Deliver the reasoning in pieces before the text, as a session connection does. */
  streamReasoning?: boolean;
  text?: string;
  tools?: ScriptTool[];
  /** End the run here with this error instead of going on. */
  fail?: string;
}

export type ScenarioId = 'short' | 'thinking' | 'fences' | 'long' | 'approval' | 'failing';

export const SCENARIOS: Array<{ id: ScenarioId; label: string; prompt: string }> = [
  { id: 'short', label: 'Play a run', prompt: 'Add a `multiply` function with a test.' },
  { id: 'thinking', label: 'Play streamed reasoning', prompt: 'Plan the move of the demo app to the new build tool.' },
  { id: 'fences', label: 'Play fenced blocks', prompt: 'Review the article and show the examples.' },
  { id: 'long', label: 'Play a long run (70 tools)', prompt: 'Rename `sum` to `add` everywhere.' },
  { id: 'approval', label: 'Play a run that needs approval', prompt: 'Clean the build folder and rebuild.' },
  { id: 'failing', label: 'Play a run that fails', prompt: 'Deploy the demo app.' },
];

const FINAL_SHORT = [
  'Added `multiply` with a test.',
  '',
  '| File | Change |',
  '|---|---|',
  '| `src/multiply.ts` | new function |',
  '| `src/multiply.test.ts` | two cases |',
  '',
  '```ts',
  'export const multiply = (a: number, b: number) => a * b;',
  '```',
].join('\n');

export function scenarioSteps(id: ScenarioId): ScriptStep[] {
  switch (id) {
    case 'fences': {
      const review = Array.from({ length: 80 }, (_, i) =>
        `  Paragraph ${i + 1}: ${i % 2 ? 'Give the source for the estimate.' : 'Lead with the result.'}`,
      );
      const code = Array.from({ length: 80 }, (_, i) => `\tconst value${i} = ${i};`);
      return [{
        text: [
          'Article review', '', '```text', ...review, '', '  End of review.  ', '```',
          '', 'Short example with `value`', '', '```', '  value  ', '```',
          '', 'TypeScript example', '', '```ts', ...code, `// ${'long line '.repeat(24)}`, '```',
        ].join('\n'),
      }];
    }
    case 'short':
      return [
        {
          reasoning:
            'The user wants a multiply function next to sum, with a test. I will look at how sum is laid out so the new file matches, then write both files and run the tests.',
          tools: [
            { name: 'read_file', args: { path: '/workspace/demo-app/src/sum.ts' }, result: { content: '1|export const sum = (a: number, b: number) => a + b;' }, ms: 500 },
            { name: 'terminal', args: { command: 'cd /workspace/demo-app && cat src/multiply.ts' }, result: { output: '', error: 'cat: src/multiply.ts: No such file or directory', exit_code: 1 }, ms: 900, error: true },
          ],
        },
        {
          text: 'There is no `multiply` yet. Writing it now, in the same style as `sum`.',
          tools: [
            { name: 'write_file', args: { path: '/workspace/demo-app/src/multiply.ts', content: 'export const multiply = (a: number, b: number) => a * b;\n' }, result: { bytes_written: 57 }, ms: 400 },
            { name: 'write_file', args: { path: '/workspace/demo-app/src/multiply.test.ts', content: "import { multiply } from './multiply';\n" }, result: { bytes_written: 210 }, ms: 400 },
            { name: 'terminal', args: { command: 'cd /workspace/demo-app && npm test' }, result: { output: '11 passed', exit_code: 0, cwd: '/workspace/demo-app' }, ms: 2600 },
          ],
        },
        { text: FINAL_SHORT },
      ];
    case 'thinking': {
      const plan = (topic: string, count: number) =>
        Array.from(
          { length: count },
          (_, i) =>
            `${i + 1}. ${topic}, part ${i + 1}: check what the current setup does here, write down what the new tool expects, and note anything that has to change before the two can be swapped without breaking the tests.`,
        ).join('\n');
      return [
        {
          reasoning: `The user wants a plan for moving the demo app to the new build tool. Before proposing steps I should understand how the project is built today.\n\n${plan('Build configuration', 9)}\n\nThe configuration file is the place to start.`,
          streamReasoning: true,
          tools: [
            { name: 'read_file', args: { path: '/workspace/demo-app/build.config.js' }, result: { content: '1|module.exports = { entry: "src/index.ts" };' }, ms: 700 },
            { name: 'terminal', args: { command: 'cd /workspace/demo-app && npm ls --depth=0' }, result: { output: 'demo-app@1.0.0', exit_code: 0 }, ms: 900 },
          ],
        },
        {
          reasoning: `The configuration is small, so the move is mostly about the test runner and the scripts.\n\n${plan('Scripts and tests', 7)}\n\nI will confirm the tests pass first, so the plan has a known starting point.`,
          streamReasoning: true,
          tools: [
            { name: 'terminal', args: { command: 'cd /workspace/demo-app && npm test' }, result: { output: '11 passed', exit_code: 0 }, ms: 1500 },
          ],
        },
        {
          reasoning: 'Everything passes. A three-step plan is enough.',
          streamReasoning: true,
          text: 'Here is the plan:\n\n1. Add the new build tool next to the current one.\n2. Move the scripts over one at a time and run the tests after each.\n3. Remove the old configuration once every script has moved.',
        },
      ];
    }
    case 'long': {
      const files = Array.from({ length: 70 }, (_, i) => `/workspace/demo-app/src/module-${String(i + 1).padStart(2, '0')}.ts`);
      return [
        {
          reasoning: 'A rename across the whole source tree. I will go file by file and run the tests at the end.',
          tools: files.map((path, i) => ({
            name: i % 5 === 4 ? 'patch' : 'read_file',
            args: i % 5 === 4 ? { path, old_text: 'sum(', new_text: 'add(' } : { path },
            result: i === 33 ? { error: `Could not find the text to replace in ${path}` } : { success: true },
            ms: 160,
            error: i === 33,
          })),
        },
        { text: 'Renamed `sum` to `add` in 13 files. One file had no match and was left as it was.' },
      ];
    }
    case 'approval':
      return [
        {
          tools: [
            { name: 'terminal', args: { command: 'rm -rf /workspace/demo-app/build' }, result: { output: '', exit_code: 0 }, ms: 600, approval: true },
            { name: 'terminal', args: { command: 'cd /workspace/demo-app && npm run build' }, result: { output: 'build finished in 1.9s', exit_code: 0 }, ms: 1900 },
          ],
        },
        { text: 'The build folder was removed and rebuilt.' },
      ];
    case 'failing':
      return [
        {
          text: 'Starting the deploy.',
          tools: [
            { name: 'terminal', args: { command: 'cd /workspace/demo-app && npm run build' }, result: { output: 'build finished in 1.9s', exit_code: 0 }, ms: 1200 },
          ],
        },
        { fail: 'The model provider returned an error (HTTP 529). The turn was not completed.' },
      ];
  }
}
