/**
 * "Deny & send": a message written while the agent waits for an approval. The agent reads a steer
 * only when its tool call returns, so the message goes first and the refusal, which ends that
 * call, only after the gateway took the message.
 */
export type DenyAndSendResult =
  /** The message was sent and the request denied; `remaining` requests still wait. */
  | { outcome: 'denied'; remaining: number }
  /** The message was sent; the request had stopped waiting, so nothing was denied. */
  | { outcome: 'settled' }
  /** The message was sent; the refusal did not get through. */
  | { outcome: 'deny-failed'; reason: string };

interface Steps {
  /** The request the user saw is still the open one, and no answer to it is on its way. */
  isOpen: () => boolean;
  /** Queues the message; throws when the gateway does not take it. */
  send: () => Promise<void>;
  /** Denies exactly that request; false when it had already stopped waiting. */
  deny: () => Promise<boolean>;
  remaining: () => number;
}

/** The request on the card is not the open one any more. */
export class ApprovalReplacedError extends Error {}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Throws only when the message was not sent, and then nothing was denied either. */
export async function denyAndSend(steps: Steps): Promise<DenyAndSendResult> {
  if (!steps.isOpen()) {
    throw new Error('The approval request changed before your message was sent. Nothing was sent or denied: check what is shown now.');
  }
  try {
    await steps.send();
  } catch (err) {
    throw new Error(`Your message was not accepted, so the request was not denied. ${reasonOf(err)}`);
  }
  if (!steps.isOpen()) return { outcome: 'settled' };
  try {
    return (await steps.deny()) ? { outcome: 'denied', remaining: steps.remaining() } : { outcome: 'settled' };
  } catch (err) {
    return err instanceof ApprovalReplacedError
      ? { outcome: 'settled' }
      : { outcome: 'deny-failed', reason: reasonOf(err) };
  }
}
