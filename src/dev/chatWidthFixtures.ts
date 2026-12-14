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
  messageCount: 10,
  source: 'api_server',
};

const LONG_PARAGRAPH =
  'This paragraph is long on purpose, so that it wraps at every chat width and the reflow is easy to see. ' +
  'Narrow keeps the line short. Comfortable is the standard width. Wide gives tables and code more room. ' +
  'Full is the widest centered column. When a panel next to the chat takes space, ' +
  'the chat area becomes smaller and the text wraps again, with no change to the setting.';

export const INLINE_PATHS = [
  'src/components/ExamplePanel.svelte:3677',
  'C:\\workspace\\demo-app\\reports\\weekly\\summary.html',
  'src/' + 'LongComponentName'.repeat(6) + '.ts',
];
export const INLINE_URL = 'https://example.org/reports/' + 'a'.repeat(100);
export const INLINE_TOKEN = 'example_identifier_'.repeat(6);

/** A small invented picture, so a message with an attachment needs no file or network. */
const SAMPLE_IMAGE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="96">' +
      '<rect width="160" height="96" rx="10" fill="#6366f1"/>' +
      '<circle cx="48" cy="48" r="22" fill="#e0e7ff"/>' +
      '<rect x="84" y="34" width="52" height="8" rx="4" fill="#e0e7ff"/>' +
      '<rect x="84" y="52" width="36" height="8" rx="4" fill="#c7d2fe"/>' +
      '</svg>',
  );

/** Invented message times, a minute apart, so every bubble carries a timestamp. */
const CHECK_START = 1_767_225_600;

/**
 * One of each case the bubble layout has to handle: a one-word, a one-line and a
 * multi-paragraph message of yours (the last with an attachment), a short reply, a long
 * reply with a table and a code block, and a long plain reply.
 */
export const CHECK_MESSAGES: PersistedMessage[] = (
  [
  { id: 1, role: 'user', content: 'Thanks' },
  { id: 2, role: 'assistant', content: 'Any time.' },
  { id: 3, role: 'user', content: 'Show me how the chat column behaves at each width.' },
  {
    id: 4,
    role: 'assistant',
    content: [
      LONG_PARAGRAPH,
      '',
      '| Mode | Limit | Behaviour |',
      '|---|---|---|',
      '| Narrow | 40rem | Centered in the chat area |',
      '| Comfortable | 48rem | Centered in the chat area |',
      '| Wide | 94rem | Centered in the chat area |',
      '| Full | 110rem | Centered in the chat area |',
      '',
      '```ts',
      'const columnWidth = Math.min(limit, chatAreaWidth - gutters); // never the window width',
      '```',
    ].join('\n'),
  },
  {
    id: 5,
    role: 'user',
    content: [
      {
        type: 'text',
        text: [
          'Two more things about the attached picture.',
          '',
          'First, the text of a long message of mine should still start at the left edge of its bubble and wrap like any paragraph, however far to the right the bubble itself sits.',
          '',
          'Second, the picture should line up with the right edge.',
        ].join('\n'),
      },
      { type: 'image_url', image_url: { url: SAMPLE_IMAGE } },
    ],
  },
  { id: 6, role: 'assistant', content: 'A short code sample:\n\n```sh\npnpm run test\n```' },
  { id: 7, role: 'user', content: 'And when the chat area gets very small?' },
  {
    id: 8,
    role: 'assistant',
    content: `All four modes use whatever width is left. ${LONG_PARAGRAPH}`,
  },
  { id: 9, role: 'user', content: 'Which files changed?' },
  {
    id: 10,
    role: 'assistant',
    content: [
      'Updated `' + INLINE_PATHS[0] + '` and saved the report to `' + INLINE_PATHS[1] + '`.',
      'Also check `' + INLINE_PATHS[2] + '`.',
      INLINE_URL,
      '`' + INLINE_TOKEN + '`',
    ].join('\n\n'),
  },
  ] as PersistedMessage[]
).map((message, index) => ({ ...message, timestamp: CHECK_START + index * 60 }));

/** What you "sent" in the simulated streaming turn of the check page. */
export const STREAM_USER_TEXT = 'Stream a reply so I can watch the bubble.';

/** The reply the check page streams word by word: a line, a paragraph, then a code block. */
export const STREAM_REPLY = [
  'Here it comes, one word at a time.',
  '',
  LONG_PARAGRAPH,
  '',
  '```ts',
  'const bubbleWidth = Math.min(column, Math.max(column * share, smallColumn));',
  '```',
  '',
  'The bubble kept one width from the first word to the last.',
].join('\n');
