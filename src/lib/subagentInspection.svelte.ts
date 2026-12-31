/**
 * The sub-agent being inspected in the chat on screen, shared by every surface that shows
 * workers: the pills in the transcript mark it, and the view that shows one worker in
 * detail follows it. Any of them may read it and any of them may change it.
 *
 * It is one id (or none) and belongs to one chat: `bindSession` names the chat it applies
 * to and drops the id whenever that chat changes, so a worker of another chat is never left
 * inspected. Nothing here is saved, and nothing is fetched because of it.
 *
 * Plain Svelte state in a module: components read `subagentInspection.inspectedId` and are
 * updated when it changes.
 */

let sessionKey = $state<string | null>(null);
let inspectedId = $state<string | null>(null);

/** Something asked of the detail view of one worker, from outside that view. */
export type SubagentCommandKind = 'steer' | 'reply' | 'stop';
export interface SubagentCommand {
  subagentId: string;
  kind: SubagentCommandKind;
}
let command = $state<SubagentCommand | null>(null);

export const subagentInspection = {
  /** The inspected worker's `subagentId`, or null when none is. */
  get inspectedId(): string | null {
    return inspectedId;
  },

  /** The chat the inspection belongs to (`subagentSessionKey`), or null with no chat open. */
  get sessionKey(): string | null {
    return sessionKey;
  },

  isInspected(subagentId: string): boolean {
    return inspectedId === subagentId;
  },

  /** Inspect this worker, replacing any other; null inspects none. */
  select(subagentId: string | null): void {
    inspectedId = subagentId || null;
    if (command && command.subagentId !== inspectedId) command = null;
  },

  /**
   * Inspect this worker and ask its detail view for one thing: put the cursor in the steer
   * or reply field, or ask the worker to stop. The view that shows the worker takes the
   * request (`takeCommand`); it is dropped when another worker, or none, is inspected instead.
   */
  request(subagentId: string, kind: SubagentCommandKind): void {
    inspectedId = subagentId;
    command = { subagentId, kind };
  },

  /** The request waiting for a detail view, if any. Reading it does not take it. */
  get command(): SubagentCommand | null {
    return command;
  },

  /** Take the request for this worker, if there is one. It is handed out once. */
  takeCommand(subagentId: string): SubagentCommandKind | null {
    if (!command || command.subagentId !== subagentId) return null;
    const kind = command.kind;
    command = null;
    return kind;
  },

  /**
   * What a click on a worker does: inspect it, or stop inspecting it when it already is.
   * A click on another worker swaps straight to that one. Returns the id now inspected.
   */
  toggle(subagentId: string): string | null {
    inspectedId = inspectedId === subagentId ? null : subagentId;
    if (command && command.subagentId !== inspectedId) command = null;
    return inspectedId;
  },

  clear(): void {
    inspectedId = null;
    command = null;
  },

  /** Name the chat on screen. A different chat starts with no worker inspected. */
  bindSession(key: string | null): void {
    if (key === sessionKey) return;
    sessionKey = key;
    inspectedId = null;
    command = null;
  },
};
