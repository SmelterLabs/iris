/**
 * Right-click on a sub-agent: a pill in the transcript and a row of the Agents tab.
 *
 * Both surfaces show the same items. What needs the worker's detail view (its stream, the
 * steer field, the stop button and its notice) opens that view, which already has the
 * handlers; nothing is steered or stopped from here directly.
 */
import type { MenuEntry } from '../contextMenu.svelte';
import type { SubagentState } from '../subagents';

/** Why live control is not offered on a host that reaches its gateway over the HTTP API. */
export const SUBAGENT_NEEDS_SESSION_CONNECTION =
  'Needs the native session connection. This host is connected over the legacy HTTP API.';

export interface SubagentMenuInput {
  worker: Pick<SubagentState, 'subagentId' | 'live' | 'summary'>;
  /** The transport can tail, steer and stop workers (`SessionSubagentRoster.supported`). */
  supported: boolean;
  /** Workers in this chat; comparing needs two. */
  workerCount: number;
}

export interface SubagentMenuActions {
  /** Show the worker's detail view. */
  open: () => void;
  /** Show the detail view with the steer field ready to type in. */
  steer: () => void;
  /** Show the detail view and ask the worker to stop. */
  stop: () => void;
  /** Open the side-by-side view with this worker on the left. Absent: no item. */
  compare?: (() => void) | null;
  copyOutput: () => void | Promise<void>;
}

export function subagentMenuItems(input: SubagentMenuInput, actions: SubagentMenuActions): MenuEntry[] {
  const { worker, supported } = input;
  const output = worker.summary?.trim() ?? '';
  return [
    { id: 'open-stream', label: 'Open stream', icon: 'eye', run: actions.open },
    // A finished worker has nothing left to steer or stop.
    worker.live && {
      id: 'steer',
      label: 'Steer…',
      icon: 'pencil',
      disabled: !supported,
      title: supported ? 'Send a course correction to this worker' : SUBAGENT_NEEDS_SESSION_CONNECTION,
      run: actions.steer,
    },
    actions.compare &&
      input.workerCount >= 2 && {
        id: 'compare',
        label: 'Compare…',
        icon: 'fork',
        run: actions.compare,
      },
    {
      id: 'copy-output',
      label: 'Copy output',
      icon: 'copy',
      disabled: !output,
      title: output ? undefined : 'This worker has not returned anything yet',
      run: actions.copyOutput,
    },
    { separator: true },
    worker.live && {
      id: 'stop',
      label: 'Stop',
      icon: 'close',
      destructive: true,
      disabled: !supported,
      title: supported ? undefined : SUBAGENT_NEEDS_SESSION_CONNECTION,
      run: actions.stop,
    },
  ];
}

/** The worker a comparison puts beside `subagentId`: the next one in the list, wrapping. */
export function compareCounterpart(
  items: readonly Pick<SubagentState, 'subagentId'>[],
  subagentId: string,
): string | undefined {
  const index = items.findIndex((item) => item.subagentId === subagentId);
  if (index < 0 || items.length < 2) return undefined;
  return items[(index + 1) % items.length].subagentId;
}
