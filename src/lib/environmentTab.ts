/**
 * Environment tab model: section registry, persisted Customize Sections visibility,
 * instruction/memory file candidates, and session export helpers.
 *
 * Plain TypeScript with no Svelte or DOM dependency.
 */
import type { SessionMetricsView } from './statusBar';
import type { PersistedMessage, RunUsage, SessionSummary } from './types';

export type EnvironmentSectionId =
  | 'environment'
  | 'pinned'
  | 'connectors'
  | 'contextUsage'
  | 'skills'
  | 'modifiedFiles'
  | 'outputs'
  | 'backgroundTasks';

export interface EnvironmentSectionMeta {
  id: EnvironmentSectionId;
  label: string;
}

export const ENVIRONMENT_SECTIONS: readonly EnvironmentSectionMeta[] = [
  { id: 'environment', label: 'Environment' },
  { id: 'pinned', label: 'Pinned in project' },
  { id: 'connectors', label: 'Connectors & MCP' },
  { id: 'contextUsage', label: 'Context & Usage' },
  { id: 'skills', label: 'Skills Used' },
  { id: 'modifiedFiles', label: 'Changed in this chat' },
  { id: 'outputs', label: 'Outputs' },
  { id: 'backgroundTasks', label: 'Background Tasks' },
];

/** Read a saved list of hidden section IDs: known IDs only, each once, in canonical order. */
export function parseHiddenEnvironmentSections(raw: unknown): EnvironmentSectionId[] {
  if (!Array.isArray(raw)) return [];
  return ENVIRONMENT_SECTIONS.map((s) => s.id).filter((id) => raw.includes(id));
}

/** Toggle a section's visibility in the hidden-sections list. */
export function toggleHiddenEnvironmentSection(
  hidden: readonly string[],
  id: EnvironmentSectionId,
): EnvironmentSectionId[] {
  const next = hidden.includes(id) ? hidden.filter((item) => item !== id) : [...hidden, id];
  return parseHiddenEnvironmentSections(next);
}

export interface QuickDocFile {
  name: string;
  path: string;
}

function joinPath(base: string, file: string): string {
  const trimmed = base.replace(/[\\/]+$/, '');
  const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${sep}${file}`;
}

/** Candidate instruction files in the active project folder. */
export function instructionDocCandidates(cwd: string | null | undefined): QuickDocFile[] {
  const root = cwd?.trim();
  if (!root) return [];
  return [
    { name: 'AGENTS.md', path: joinPath(root, 'AGENTS.md') },
    { name: 'CLAUDE.md', path: joinPath(root, 'CLAUDE.md') },
  ];
}

/** Candidate memory files in the Hermes home (or project folder fallback). */
export function memoryDocCandidates(
  hermesHome: string | null | undefined,
  cwd: string | null | undefined,
): QuickDocFile[] {
  const home = hermesHome?.trim();
  if (home) {
    return [
      { name: 'MEMORY.md', path: joinPath(joinPath(home, 'memories'), 'MEMORY.md') },
      { name: 'USER.md', path: joinPath(joinPath(home, 'memories'), 'USER.md') },
    ];
  }
  const root = cwd?.trim();
  if (!root) return [];
  return [
    { name: 'MEMORY.md', path: joinPath(root, 'MEMORY.md') },
    { name: 'USER.md', path: joinPath(root, 'USER.md') },
  ];
}

export interface MessageRoleCounts {
  total: number;
  user: number;
  assistant: number;
  tool: number;
  other: number;
}

/** Count user, assistant, tool, and other messages from loaded session history. */
export function summarizeMessageRoles(messages: readonly PersistedMessage[]): MessageRoleCounts {
  let user = 0;
  let assistant = 0;
  let tool = 0;
  let other = 0;
  for (const msg of messages) {
    if (msg.role === 'user') user += 1;
    else if (msg.role === 'assistant') assistant += 1;
    else if (msg.role === 'tool') tool += 1;
    else other += 1;
  }
  return { total: messages.length, user, assistant, tool, other };
}

/** Build a clean, product-only JSON export object for a session's Context & Usage drill-down. */
export function buildSessionExportJson(input: {
  session: SessionSummary;
  metrics: SessionMetricsView | null;
  lastUsage: RunUsage | null;
  messages: readonly PersistedMessage[];
}): string {
  const payload = {
    exportedAt: new Date().toISOString(),
    session: {
      id: input.session.id,
      title: input.session.title,
      agentName: input.session.agentName,
      projectName: input.session.projectName,
      provider: input.metrics?.provider ?? input.session.provider,
      model: input.metrics?.model ?? input.session.model,
      messageCount: input.session.messageCount,
      createdAt: input.session.createdAt,
      updatedAt: input.session.updatedAt,
    },
    usage: {
      context: input.metrics?.context ?? null,
      tokens: input.metrics?.tokens ?? null,
      lastTurnUsage: input.lastUsage ?? null,
    },
    messages: input.messages,
  };
  return JSON.stringify(payload, null, 2);
}

/** Extract readable plain text from a raw persisted message content field. */
export function rawMessagePreview(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}
