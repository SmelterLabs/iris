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
  | 'sandbox'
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
  { id: 'sandbox', label: 'Sandbox setup' },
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

/**
 * Maximum characters kept for a 3-line raw message preview card.
 * Exceeds what 3 clamped lines can display while avoiding multi-megabyte DOM layout work.
 */
export const MAX_RAW_PREVIEW_CHARS = 480;

function clipPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function boundedJsonPreview(value: unknown, maxChars: number): string {
  if (!Number.isFinite(maxChars)) return JSON.stringify(value) ?? '';
  const limit = maxChars + 1;
  let out = '';
  const stack = new Set<object>();

  const append = (chunk: string): boolean => {
    out += chunk;
    return out.length >= limit;
  };

  const write = (node: unknown): boolean => {
    if (node !== null && typeof node === 'object') {
      const toJson = (node as { toJSON?: unknown }).toJSON;
      if (typeof toJson === 'function') {
        node = (toJson as () => unknown).call(node);
      }
    }
    if (node === null) return append('null');
    const kind = typeof node;
    if (kind === 'string') {
      const text = node as string;
      return append(JSON.stringify(text.length > limit ? text.slice(0, limit) : text));
    }
    if (kind === 'number') return append(Number.isFinite(node as number) ? String(node) : 'null');
    if (kind === 'boolean') return append(node ? 'true' : 'false');
    if (kind === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
    if (kind !== 'object') return false;

    const obj = node as object;
    if (stack.has(obj)) throw new TypeError('Converting circular structure to JSON');
    stack.add(obj);
    try {
      if (Array.isArray(obj)) {
        if (append('[')) return true;
        for (let i = 0; i < obj.length; i += 1) {
          if (i > 0 && append(',')) return true;
          const item = obj[i];
          const itemKind = typeof item;
          if (item === undefined || itemKind === 'function' || itemKind === 'symbol') {
            if (append('null')) return true;
          } else if (write(item)) {
            return true;
          }
        }
        return append(']');
      }
      if (append('{')) return true;
      let first = true;
      for (const key in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        const val = (obj as Record<string, unknown>)[key];
        const valKind = typeof val;
        if (val === undefined || valKind === 'function' || valKind === 'symbol') continue;
        if (!first && append(',')) return true;
        first = false;
        const keyHead = key.length > limit ? key.slice(0, limit) : key;
        if (append(`${JSON.stringify(keyHead)}:`)) return true;
        if (write(val)) return true;
      }
      return append('}');
    } finally {
      stack.delete(obj);
    }
  };

  write(value);
  return clipPreview(out, maxChars);
}

/**
 * Extract readable plain text from a raw persisted message content field,
 * capped at `maxChars` characters (default `MAX_RAW_PREVIEW_CHARS`) for 3-line preview cards.
 */
export function rawMessagePreview(content: unknown, maxChars: number = MAX_RAW_PREVIEW_CHARS): string {
  if (content === null || content === undefined || Number.isNaN(maxChars) || maxChars <= 0) return '';
  const cap = Number.isFinite(maxChars) ? Math.floor(maxChars) : maxChars;
  if (cap <= 0) return '';
  if (typeof content === 'string') return clipPreview(content, cap);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    let length = 0;
    for (const part of content) {
      const text =
        typeof part === 'string'
          ? part
          : part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : '';
      if (!text) continue;
      const sep = parts.length > 0 ? 1 : 0;
      if (length + sep + text.length > cap) {
        const take = Math.max(1, cap - length - sep + 1);
        parts.push(text.slice(0, take));
        return clipPreview(parts.join('\n'), cap);
      }
      parts.push(text);
      length += sep + text.length;
    }
    return parts.join('\n');
  }
  try {
    return boundedJsonPreview(content, cap);
  } catch {
    return clipPreview(String(content), cap);
  }
}
