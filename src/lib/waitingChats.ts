/** A chat that waits for the user: an approval or a question. */
export interface WaitingChat {
  /** The session key, `agentId:sessionId`. */
  key: string;
  /** When the agent stops waiting, in local milliseconds; null when the gateway did not say. */
  deadline: number | null;
}

/**
 * The chat to go to next: the one with the soonest deadline, or, when `current` is itself
 * waiting, the one after it, starting over after the last. Chats without a deadline come last,
 * in the order given.
 */
export function nextWaitingChat(waiting: readonly WaitingChat[], current: string | null): string | null {
  const time = (chat: WaitingChat) => chat.deadline ?? Number.MAX_VALUE;
  const keys = [...new Set([...waiting].sort((a, b) => time(a) - time(b)).map((chat) => chat.key))];
  if (keys.length === 0) return null;
  // Not found is -1, so the soonest is next.
  return keys[(keys.indexOf(current ?? '') + 1) % keys.length];
}
