/**
 * Right-click on a sub-agent: a pill in the transcript, a row of the agent pane over the chat
 * and a row of the Agents tab.
 *
 * Every surface shows the same items. What needs the worker's detail view (its stream, the
 * steer field, the stop button and its notice) opens that view, which already has the
 * handlers; nothing is steered or stopped from here directly.
 */
import { reportMenuProblem, type MenuEntry } from '../contextMenu.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentState } from '../subagents';
import { copyText } from './clipboard';

/** Why live control is not offered on a host that reaches its gateway over the HTTP API. */
export const SUBAGENT_NEEDS_SESSION_CONNECTION =
  'Needs the native session connection. This host is connected over the legacy HTTP API.';

/** Why Steer is off for a worker that has not started taking course corrections. */
export const SUBAGENT_NOT_TAKING_STEER = 'This worker is not taking steering yet';

export interface SubagentMenuInput {
  worker: Pick<SubagentState, 'subagentId' | 'live' | 'summary' | 'acceptingSteer'>;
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
  // The steer field of the detail view is off under the same two conditions.
  const steerOff = !supported
    ? SUBAGENT_NEEDS_SESSION_CONNECTION
    : worker.acceptingSteer
      ? null
      : SUBAGENT_NOT_TAKING_STEER;
  return [
    { id: 'open-stream', label: 'Open stream', icon: 'eye', run: actions.open },
    // A finished worker has nothing left to steer or stop.
    worker.live && {
      id: 'steer',
      label: 'Steer…',
      icon: 'pencil',
      disabled: steerOff !== null,
      title: steerOff ?? 'Send a course correction to this worker',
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

/**
 * The menu of a worker shown in a list (a pill, a row of the agent pane or of the Agents
 * tab). These surfaces have no steer field or stop button of their own: the items inspect
 * the worker, which opens the stream pane, and leave it the request
 * (`subagentInspection.request`). `onInspect` tells a host that wants to know.
 */
export function chatSubagentMenu(
  worker: SubagentState,
  roster: SessionSubagentRoster,
  onInspect?: ((subagentId: string | null) => void) | null,
  onCompare?: ((leftId?: string, rightId?: string) => void) | null,
): MenuEntry[] {
  const id = worker.subagentId;
  const ask = (kind: 'steer' | 'stop') => () => {
    subagentInspection.request(id, kind);
    onInspect?.(id);
  };
  return subagentMenuItems(
    { worker, supported: roster.supported, workerCount: roster.items.length },
    {
      open: () => {
        subagentInspection.select(id);
        onInspect?.(id);
      },
      steer: ask('steer'),
      stop: ask('stop'),
      compare: onCompare ? () => onCompare(id, compareCounterpart(roster.items, id)) : null,
      copyOutput: () =>
        copyText(worker.summary ?? '').catch(() => reportMenuProblem('Could not copy the output.')),
    },
  );
}
