import { invokeCommand } from './transport';
import type { ContextHistory } from './types';

/**
 * The two commands behind **Clear context**. Both reach the gateway over the session
 * connection; the usage figures the context ring draws are not read here, they are the
 * session metrics `App.svelte` already holds.
 */

/**
 * Clear a session's context: it continues under the same id with an empty context window.
 * Rejects with the gateway's reason when it refuses (a turn is running, an HTTP API chat).
 */
export async function clearSessionContext(agentId: string, sessionId: string): Promise<void> {
  await invokeCommand<unknown>('clear_session_context', { agentId, sessionId });
}

/** What a session held before each clear, and whether its context can be cleared at all. */
export async function getSessionContextHistory(
  agentId: string,
  sessionId: string,
  limit?: number,
): Promise<ContextHistory> {
  return invokeCommand<ContextHistory>('get_session_context_history', {
    agentId,
    sessionId,
    limit: limit ?? null,
  });
}
