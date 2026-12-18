/**
 * The question Iris asks before it restarts a gateway that still has background tasks.
 *
 * A gateway restart takes the gateway's record of its background tasks with it: a dev server
 * or test run an agent left going may be ended, or keep running with its earlier output no
 * longer readable. `confirmGatewayRestart(...)` reads the tasks that are still going on that
 * gateway. With none it resolves to `true` at once. Otherwise it shows the dialog rendered by
 * `GatewayRestartGuardHost.svelte` (mounted once in `App.svelte`), which lists them and lets
 * the user cancel, stop them first, or restart without stopping them.
 *
 * The guard never stands in the way of a restart it cannot judge: when the tasks cannot be
 * read (an older gateway, one that is not answering) it resolves to `true`.
 */
import {
  activeTasks,
  backgroundTaskApi,
  describeControlFailure,
  taskKey,
  type BackgroundTaskApi,
} from './backgroundTasks';
import { refreshSessionTasks } from './sessionTaskActivity.svelte';
import type { BackgroundTask } from './types';

export interface GatewayRestartRequest {
  /** The host whose gateway restarts. Null when it is not known: every host's tasks count. */
  hostId: string | null;
  hostName?: string | null;
  /** What the user asked for, as the button that continues names it ("Restart gateway"). */
  actionLabel: string;
  api?: BackgroundTaskApi;
}

export interface PendingGatewayRestart {
  id: number;
  hostName: string | null;
  actionLabel: string;
  /** The tasks still going, as last read. */
  tasks: BackgroundTask[];
  /** Stop requests are in flight. */
  stopping: boolean;
  /** Why a task could not be stopped, by `taskKey`. */
  failures: Record<string, string>;
}

/** The dialog on screen, if any. Read by `GatewayRestartGuardHost.svelte`. */
export const gatewayRestartGuardState = $state<{ current: PendingGatewayRestart | null }>({
  current: null,
});

/** How long the guard waits for the task list before letting the restart go ahead. */
export const RESTART_GUARD_LIST_TIMEOUT_MS = 4000;

let nextId = 1;
let resolveCurrent: ((proceed: boolean) => void) | null = null;
let currentApi: BackgroundTaskApi = backgroundTaskApi;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** The tasks still going on the gateway of `hostId`; empty when they cannot be read. */
export async function tasksAtRiskOfRestart(
  hostId: string | null,
  api: BackgroundTaskApi = backgroundTaskApi,
): Promise<BackgroundTask[]> {
  try {
    const list = await withTimeout(
      Promise.resolve().then(() => api.listAll({ includeExited: false })),
      RESTART_GUARD_LIST_TIMEOUT_MS,
    );
    return activeTasks(list.tasks).filter((task) => hostId === null || task.hostId === hostId);
  } catch {
    return [];
  }
}

/**
 * Resolves to `true` when the restart may go ahead: no task is at risk, or the user chose to
 * continue. Resolves to `false` when the user cancelled.
 */
export async function confirmGatewayRestart(request: GatewayRestartRequest): Promise<boolean> {
  const api = request.api ?? backgroundTaskApi;
  const tasks = await tasksAtRiskOfRestart(request.hostId, api);
  if (tasks.length === 0) return true;
  // One question at a time: a newer request cancels the one on screen.
  resolveCurrent?.(false);
  currentApi = api;
  return new Promise<boolean>((resolve) => {
    resolveCurrent = resolve;
    gatewayRestartGuardState.current = {
      id: nextId++,
      hostName: request.hostName?.trim() || null,
      actionLabel: request.actionLabel,
      tasks,
      stopping: false,
      failures: {},
    };
  });
}

/** Close the dialog: `true` continues with the restart, `false` cancels it. */
export function settleGatewayRestartGuard(proceed: boolean): void {
  const resolve = resolveCurrent;
  if (!resolve) return;
  resolveCurrent = null;
  gatewayRestartGuardState.current = null;
  resolve(proceed);
}

/**
 * Stop every listed task, then continue with the restart. When a task cannot be stopped the
 * dialog stays open with the reason, and the user decides again.
 */
export async function stopTasksAndContinue(): Promise<void> {
  const pending = gatewayRestartGuardState.current;
  if (!pending || pending.stopping) return;
  const id = pending.id;
  pending.stopping = true;
  pending.failures = {};
  const failures: Record<string, string> = {};
  const remaining: BackgroundTask[] = [];
  await Promise.all(
    pending.tasks.map(async (task) => {
      try {
        const result = await currentApi.control(task.agentId, task.id, 'stop');
        // A task the gateway no longer knows is not running any more either.
        if (result.ok || result.code === 'not_found') return;
        failures[taskKey(task)] = describeControlFailure(result) ?? 'The task could not be stopped.';
        remaining.push(result.task ?? task);
      } catch (err) {
        failures[taskKey(task)] = err instanceof Error ? err.message : String(err);
        remaining.push(task);
      }
    }),
  );
  void refreshSessionTasks();
  const now = gatewayRestartGuardState.current;
  if (!now || now.id !== id) return;
  if (remaining.length === 0) {
    settleGatewayRestartGuard(true);
    return;
  }
  // In the order they were listed.
  const order = new Map(now.tasks.map((task, index) => [taskKey(task), index]));
  remaining.sort((a, b) => (order.get(taskKey(a)) ?? 0) - (order.get(taskKey(b)) ?? 0));
  now.tasks = remaining;
  now.failures = failures;
  now.stopping = false;
}

/** Test hook: drop any open dialog without answering it. */
export function _resetGatewayRestartGuardForTest(): void {
  resolveCurrent?.(false);
  resolveCurrent = null;
  gatewayRestartGuardState.current = null;
  currentApi = backgroundTaskApi;
}
