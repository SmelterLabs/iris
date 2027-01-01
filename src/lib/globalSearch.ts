/**
 * What the search box over the window (Ctrl+K) finds besides settings: chats by name, words
 * inside messages, and actions. Plain TypeScript, no Svelte or DOM dependency.
 */
import { filterSessions } from './sessions';
import { getShortcut, shortcutLabel, type ShortcutId } from './shortcuts';
import type {
  AgentConfig,
  HostConfig,
  MessageSearchHit,
  MessageSearchResult,
  SessionSummary,
} from './types';

/** Shorter searches match nearly every message, so only names, settings and actions are searched. */
export const MIN_MESSAGE_QUERY = 2;
export const MAX_CHATS = 5;
export const MAX_MESSAGES = 50;

export type SearchAction =
  | { id: ShortcutId; run: () => void }
  | { id: string; label: string; keywords?: string; run: () => void };

export function isShortcutAction(
  action: SearchAction,
): action is { id: ShortcutId; run: () => void } {
  return !('label' in action);
}

/** A found chat, by name or by one of its messages. */
export interface ChatResult {
  key: string;
  agentId: string;
  sessionId: string;
  title: string;
  agentName: string;
  /** Epoch seconds, or null when unknown. */
  lastActive: number | null;
  archived: boolean;
  /** The found message; null when the chat was found by its name. */
  message: { snippet: string; role: string } | null;
}

/** What one agent's search came to. */
export type AgentOutcome =
  | { state: 'pending' }
  | { state: 'done'; result: MessageSearchResult }
  | { state: 'failed'; reason: string };

const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

export function matchesWords(text: string, query: string): boolean {
  const haystack = text.toLowerCase();
  return wordsOf(query).every((word) => haystack.includes(word));
}

const byAge = (a: ChatResult, b: ChatResult) => (b.lastActive ?? 0) - (a.lastActive ?? 0);

/**
 * Chats found by name: the loaded ones, on every host, then those a gateway found by name or
 * id among its older ones.
 */
export function chatResults(
  query: string,
  sessions: readonly SessionSummary[],
  hits: readonly ChatResult[],
): ChatResult[] {
  if (wordsOf(query).length === 0) return [];
  const loaded = filterSessions(sessions, { showArchived: true })
    .filter((s) => matchesWords(s.title, query))
    .map(
      (s): ChatResult => ({
        key: `chat:${s.agentId}:${s.id}`,
        agentId: s.agentId,
        sessionId: s.id,
        title: s.title,
        agentName: s.agentName,
        lastActive: s.updatedAt || null,
        archived: s.archived,
        message: null,
      }),
    );
  const known = new Set(loaded.map((chat) => chat.key));
  const older = hits.filter((hit) => hit.message === null && !known.has(hit.key));
  return [...loaded, ...older].sort(byAge).slice(0, MAX_CHATS);
}

/** Everything the agents found, as rows. A loaded chat keeps the name the sidebar shows. */
export function hitRows(
  outcomes: ReadonlyMap<string, AgentOutcome>,
  agents: readonly AgentConfig[],
  sessions: readonly SessionSummary[],
): ChatResult[] {
  const titles = new Map(sessions.map((s) => [`${s.agentId}:${s.id}`, s.title]));
  const rows: { row: ChatResult; exact: boolean }[] = [];
  for (const agent of agents) {
    const outcome = outcomes.get(agent.id);
    if (outcome?.state !== 'done') continue;
    for (const hit of outcome.result.hits) rows.push({ row: toRow(hit, agent, titles), exact: hit.exact });
  }
  // The words as typed come before chats that only hold each of them somewhere.
  return rows
    .sort((a, b) => Number(b.exact) - Number(a.exact) || byAge(a.row, b.row))
    .map(({ row }) => row);
}

function toRow(hit: MessageSearchHit, agent: AgentConfig, titles: ReadonlyMap<string, string>): ChatResult {
  const id = `${agent.id}:${hit.sessionId}`;
  return {
    key: `${hit.role ? 'message' : 'chat'}:${id}`,
    agentId: agent.id,
    sessionId: hit.sessionId,
    title: titles.get(id) ?? hit.title ?? 'Untitled session',
    agentName: agent.name,
    lastActive: hit.lastActive,
    archived: hit.archived,
    message: hit.role ? { snippet: hit.snippet, role: hit.role } : null,
  };
}

/** Who wrote the found message, as the row names them. */
export function hitAuthor(row: ChatResult): string {
  if (row.message?.role === 'user') return 'You';
  if (row.message?.role === 'tool') return `${row.agentName}, tool output`;
  return row.agentName;
}

/** Actions whose description, keywords or keys hold every word; all of them without a query. */
export function actionResults(query: string, actions: readonly SearchAction[]) {
  return actions
    .map((action) => {
      if (isShortcutAction(action)) {
        const label = getShortcut(action.id).description;
        const keys = shortcutLabel(action.id);
        return {
          ...action,
          key: `action:${action.id}`,
          label,
          keys,
          haystack: `${label} ${keys}`,
        };
      }
      return {
        ...action,
        key: `action:${action.id}`,
        label: action.label,
        keys: '',
        haystack: `${action.label} ${action.keywords ?? ''}`,
      };
    })
    .filter((action) => matchesWords(action.haystack, query));
}

/**
 * One sentence per machine whose messages were not searched, so that no result is never taken
 * for "it is not there". Agents are named only when others on the same machine were searched.
 */
export function unsearchedNotes(
  outcomes: ReadonlyMap<string, AgentOutcome>,
  agents: readonly AgentConfig[],
  hosts: readonly HostConfig[],
): string[] {
  const notes: string[] = [];
  for (const host of hosts) {
    const own = agents.filter((agent) => agent.hostId === host.id);
    const reasons = new Map<string, string[]>();
    for (const agent of own) {
      const outcome = outcomes.get(agent.id);
      let reason: string | null = null;
      if (outcome?.state === 'failed') reason = outcome.reason;
      else if (outcome?.state === 'done' && !outcome.result.supported) {
        reason = 'its connection or its version of Hermes has no message search.';
      }
      if (reason) reasons.set(reason, [...(reasons.get(reason) ?? []), agent.name]);
    }
    for (const [reason, names] of reasons) {
      const where = names.length === own.length ? host.name : `${host.name} (${names.join(', ')})`;
      notes.push(`Messages on ${where} were not searched: ${reason}`);
    }
  }
  return notes;
}
