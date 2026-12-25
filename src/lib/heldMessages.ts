/**
 * "Send when done": the message a chat holds until its agent has finished. One per chat; a second
 * one is added to it. It goes out by itself only when the work is done. After anything else (the
 * work failed or was stopped, Iris was closed) it stays and the user is asked. Plain TypeScript,
 * no Svelte dependency.
 */
import { addChips, chipsToStore, parseStoredChips } from './attachments';
import type { ActiveRunState, ChatAttachment } from './types';

export interface HeldMessage {
  text: string;
  attachments: ChatAttachment[];
  /** `waiting` for the running turn, `sending`, or `asking` the user what to do with it. */
  state: 'waiting' | 'sending' | 'asking';
  /** Why it was not sent; only while `asking`. */
  reason?: string;
}

/**
 * Hold a message, after the one that already waits in this chat. Throws, with nothing changed,
 * when the two cannot go out as one message.
 */
export function holdMessage(
  current: HeldMessage | undefined,
  text: string,
  attachments: readonly ChatAttachment[],
): HeldMessage {
  if (!current) return { text, attachments: [...attachments], state: 'waiting' };
  if (current.state === 'sending') {
    throw new Error('The waiting message is being sent. Try again in a moment.');
  }
  // A gateway reads a command only at the start of a message, and then as the whole of it.
  if (current.text.startsWith('/') || text.startsWith('/')) {
    throw new Error('A message is waiting already, and a command has to go on its own. Edit or remove the waiting message first.');
  }
  const { chips, rejected } = addChips(current.attachments, attachments, null);
  if (rejected.length > 0) {
    throw new Error(
      `The waiting message cannot take these attachments. ${rejected.map((r) => r.message).filter(Boolean).join(' ')}`.trim(),
    );
  }
  return { text: joinTexts(current.text, text), attachments: chips, state: 'waiting' };
}

/** Two texts as one message, a blank line between them. */
export function joinTexts(first: string, second: string): string {
  return [first, second].filter((part) => part.trim()).join('\n\n');
}

/** Why the message may not go out by itself after this turn; null when the work is done. */
export function askReason(
  run: Pick<ActiveRunState, 'status' | 'pendingSteer'>,
  stopRequested: boolean,
): string | null {
  // Asked to stop, a turn can still finish first. The user meant to halt it either way.
  if (run.status === 'cancelled' || stopRequested) return 'The work was stopped.';
  if (run.status === 'failed') return 'The work failed.';
  if (run.status === 'interrupted') return 'The work was interrupted.';
  if (run.pendingSteer) return 'Your steer did not reach the agent.';
  return null;
}

// --- Across a restart --------------------------------------------------------------------------

/**
 * One entry per chat, kept by the window that holds the message (each phone or browser has its
 * own), so another device can neither send it as well nor overwrite it.
 */
const STORAGE_PREFIX = 'iris.heldMessage:';

export function storeHeldMessage(sessionKey: string, held: HeldMessage | null): void {
  try {
    if (!held) localStorage.removeItem(STORAGE_PREFIX + sessionKey);
    else {
      localStorage.setItem(
        STORAGE_PREFIX + sessionKey,
        JSON.stringify({ ...held, attachments: chipsToStore(held.attachments) }),
      );
    }
  } catch {
    // Without storage the message lasts as long as the window.
  }
}

/**
 * The messages that were held when Iris was closed, by session key. How the work ended meanwhile
 * is not known, so each one asks.
 */
export function loadHeldMessages(agentIds: ReadonlySet<string>): Record<string, HeldMessage> {
  const found: Record<string, HeldMessage> = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const name = localStorage.key(i);
      if (!name?.startsWith(STORAGE_PREFIX)) continue;
      const key = name.slice(STORAGE_PREFIX.length);
      if (!agentIds.has(key.slice(0, key.indexOf(':')))) continue;
      const held = parseHeldMessage(localStorage.getItem(name));
      if (held) found[key] = held;
    }
  } catch {
    // Nothing to bring back.
  }
  return found;
}

function parseHeldMessage(raw: string | null): HeldMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? 'null');
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const stored = value as Record<string, unknown>;
  const text = typeof stored.text === 'string' ? stored.text : '';
  const attachments = parseStoredChips(stored.attachments);
  if (!text.trim() && attachments.length === 0) return null;
  const reason =
    stored.state === 'asking' && typeof stored.reason === 'string' && stored.reason
      ? stored.reason
      : stored.state === 'sending'
        ? 'Iris was closed while this was being sent. Check the chat for it first.'
        : 'Iris was closed while this waited.';
  return { text, attachments, state: 'asking', reason };
}
