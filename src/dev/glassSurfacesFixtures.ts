import type { AgentConfig, HostConfig, PersistedMessage, SessionSummary, SkillInfo } from '../lib/types';

/** Invented roster, sessions and a text-heavy transcript for the floating surfaces check. */
export const GLASS_HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
];

export const GLASS_AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'agent-alpha', color: '#c084fc', defaultProject: '/workspace/demo-app' },
  { id: 'agent-beta', hostId: 'host-local', profile: 'beta', name: 'agent-beta', color: '#f472b6', defaultProject: null },
];

const now = Math.floor(Date.now() / 1000);

function session(index: number, title: string, agent: AgentConfig, projectName: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: `session-${index}`,
    title,
    preview: '',
    hostId: agent.hostId,
    agentId: agent.id,
    agentName: agent.name,
    agentColor: agent.color,
    projectName,
    cwd: `/workspace/${projectName}`,
    gitBranch: 'main',
    model: 'alpha-large',
    provider: 'provider-alpha',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: now - index * 900 - 600,
    updatedAt: now - index * 900,
    messageCount: 6,
    source: 'api_server',
    ...overrides,
  };
}

const TITLES = [
  'Review the release checklist',
  'Refactor invoice export',
  'Summarize supplier emails',
  'Fix flaky login test',
  'Plan the onboarding flow',
  'Draft release notes for the next version',
  'Research map providers',
  'Set up lint rules',
  'Weekly metrics rollup',
  'Sync the staging database',
  'Rename config keys',
  'Nightly backup check',
  'Compare pricing tiers',
  'Write the migration guide',
];

export const GLASS_SESSIONS: SessionSummary[] = TITLES.map((title, index) =>
  session(index + 1, title, GLASS_AGENTS[index % 2], ['demo-app', 'docs-site', 'ops'][index % 3], {
    unread: index % 5 === 2,
    pinned: index === 1,
  }),
);

export const GLASS_SESSION = GLASS_SESSIONS[0];

export const GLASS_SKILLS: SkillInfo[] = [
  { name: 'release-notes', description: 'Draft release notes from merged changes.', category: 'writing' },
  { name: 'review', description: 'Review the current change for bugs.', category: 'code' },
  { name: 'summarize', description: 'Summarize a long document or thread.', category: 'writing' },
  { name: 'test-plan', description: 'Write a test plan for a feature.', category: 'code' },
];

const PARAGRAPH =
  'Every item on the checklist has an owner and a date. **Bold words stand out** in the text, `inline code` sits on ' +
  'its own background, and long lines wrap so the area behind an open menu is full of letters. ' +
  'The build is tagged, the changelog is written and the installers are signed before anything is announced.';

const TABLE = [
  '| Step | Owner | Status | Notes |',
  '|---|---|---|---|',
  '| Tag the build | agent-alpha | Done | Tagged from the main branch |',
  '| Write the changelog | agent-beta | Done | Grouped by area |',
  '| Sign the installers | agent-alpha | Waiting | Needs the signing key |',
  '| Publish the notes | agent-beta | Not started | After the installers |',
].join('\n');

const CODE = [
  '```ts',
  'export function nextVersion(current: string, kind: "major" | "minor" | "patch"): string {',
  '  const [major, minor, patch] = current.split(".").map(Number);',
  '  if (kind === "major") return `${major + 1}.0.0`;',
  '  if (kind === "minor") return `${major}.${minor + 1}.0`;',
  '  return `${major}.${minor}.${patch + 1}`;',
  '}',
  '```',
].join('\n');

/** Long replies with headings, a table and code, so text sits behind every popup. */
export const GLASS_CHECK_MESSAGES: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'Walk me through the release checklist, with every step and who owns it.' },
  { id: 2, role: 'assistant', content: `## Release checklist\n\n${PARAGRAPH}\n\n${TABLE}\n\n${PARAGRAPH}` },
  { id: 3, role: 'user', content: 'How is the next version number worked out? Show the code.' },
  { id: 4, role: 'assistant', content: `### Version numbers\n\n${PARAGRAPH}\n\n${CODE}\n\n${PARAGRAPH}` },
  { id: 5, role: 'user', content: 'And what is still open before we can publish? Be thorough, I want the whole list on one screen.' },
  {
    id: 6,
    role: 'assistant',
    content: `### Still open\n\n${PARAGRAPH}\n\n1. **Sign the installers** once the key is available.\n2. **Publish the notes** on the site and in the app.\n3. **Announce the release** to everyone on the list.\n\n${PARAGRAPH}\n\n${TABLE}\n\n${PARAGRAPH}`,
  },
];
