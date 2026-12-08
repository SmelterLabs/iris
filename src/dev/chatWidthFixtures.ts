import type { PersistedMessage, SessionSummary } from '../lib/types';

/** Invented session and transcript for the chat width layout check. */
export const CHECK_SESSION: SessionSummary = {
  id: 'session-demo',
  title: 'Demo session for the chat width check',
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
  messageCount: 4,
  source: 'api_server',
};

const LONG_PARAGRAPH =
  'This paragraph is long on purpose, so that it wraps at every chat width and the reflow is easy to see. ' +
  'Narrow keeps the line short. Comfortable is the standard width. Wide gives tables and code more room. ' +
  'Full runs from one edge of the chat area to the other. When a panel next to the chat takes space, ' +
  'the chat area becomes smaller and the text wraps again, with no change to the setting.';

export const CHECK_MESSAGES: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'Show me how the chat column behaves at each width.' },
  {
    id: 2,
    role: 'assistant',
    content: [
      LONG_PARAGRAPH,
      '',
      '| Mode | Limit | Behaviour |',
      '|---|---|---|',
      '| Narrow | 40rem | Centered in the chat area |',
      '| Comfortable | 48rem | Centered in the chat area |',
      '| Wide | 64rem | Centered in the chat area |',
      '| Full | none | Fills the chat area |',
      '',
      '```ts',
      'const columnWidth = Math.min(limit, chatAreaWidth - gutters); // never the window width',
      '```',
    ].join('\n'),
  },
  { id: 3, role: 'user', content: 'And when the chat area gets very small?' },
  {
    id: 4,
    role: 'assistant',
    content: `All four modes use whatever width is left. ${LONG_PARAGRAPH}`,
  },
];
