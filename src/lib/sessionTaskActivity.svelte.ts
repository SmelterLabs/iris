/**
 * Which sessions have a background task going, for the marks on the session list's rows.
 *
 * One list of every agent's tasks still going is read for the whole app. It is read when the
 * session list comes on screen, when the window regains focus and when a turn ends, and again
 * every few seconds only while a turn runs (a turn is what starts a task), while a task is
 * going (to see it end) or while a gateway is still connecting. With nothing running nothing
 * is polled.
 *
 * A gateway that is reconnecting (after a restart, say) keeps its last known tasks until it
 * answers again, so a mark does not flicker off and back on while it comes back.
 */
import {
  activeTasks,
  backgroundTaskApi,
  reconcileTaskRows,
  TASK_LIST_POLL_MS,
  type BackgroundTaskApi,
} from './backgroundTasks';
import { sessionKeyOf } from './pendingSessions';
import type { BackgroundTask } from './types';

/** Tasks going, by session key (`agentId:sessionId`). */
export const sessionTaskActivity = $state<{ counts: Record<string, number> }>({ counts: {} });

/** How many background tasks of the session are going (running or paused). */
export function sessionTaskCount(session: { agentId: string; id: string }): number {
  return sessionTaskActivity.counts[sessionKeyOf(session)] ?? 0;
}

/** How many reads in a row may retry a gateway that is not answering with nothing else to wait for. */
const MAX_IDLE_RETRIES = 3;

let api: BackgroundTaskApi = backgroundTaskApi;
let tasks: BackgroundTask[] = [];
let watchers = 0;
let turnsRunning = false;
let reading = false;
let queued = false;
let retries = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

function countBySession(list: readonly BackgroundTask[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const task of activeTasks(list)) {
    if (!task.sessionId) continue;
    const key = sessionKeyOf({ agentId: task.agentId, id: task.sessionId });
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function schedule(retry: boolean) {
  clearTimeout(timer);
  timer = undefined;
  if (watchers === 0) return;
  retries = retry ? retries + 1 : 0;
  const going = activeTasks(tasks).length > 0;
  if (turnsRunning || going || (retry && retries <= MAX_IDLE_RETRIES)) {
    timer = setTimeout(() => void refreshSessionTasks(), TASK_LIST_POLL_MS);
  }
}

/** Read the tasks again now. Reads never overlap; one asked for during a read follows it. */
export async function refreshSessionTasks(): Promise<void> {
  if (watchers === 0) return;
  if (reading) {
    queued = true;
    return;
  }
  reading = true;
  const mine = generation;
  let retry = false;
  try {
    const answer = await Promise.resolve().then(() => api.listAll({ includeExited: false }));
    if (mine !== generation) return;
    retry = answer.sources.some(
      (source) => source.reason === 'connecting' || source.reason === 'gateway_unavailable',
    );
    tasks = reconcileTaskRows(tasks, answer).tasks;
  } catch {
    // Keep the marks as they were; the next read decides.
    retry = true;
  } finally {
    if (mine === generation) {
      reading = false;
      const counts = countBySession(tasks);
      if (!sameCounts(counts, sessionTaskActivity.counts)) sessionTaskActivity.counts = counts;
      if (queued && watchers > 0) {
        queued = false;
        void refreshSessionTasks();
      } else {
        queued = false;
        schedule(retry);
      }
    }
  }
}

/**
 * Tell the tracker whether any listed session is in a turn. A turn starting begins the
 * periodic read; a turn ending reads once more, as the turn may have started a task.
 */
export function setSessionTurnsRunning(running: boolean): void {
  if (running === turnsRunning) return;
  turnsRunning = running;
  if (watchers === 0) return;
  if (running && timer === undefined && !reading) schedule(false);
  else if (!running) void refreshSessionTasks();
}

function onFocus() {
  void refreshSessionTasks();
}

/** Start tracking while a session list is on screen. Returns the function that stops it. */
export function watchSessionTasks(): () => void {
  watchers += 1;
  if (watchers === 1) {
    window.addEventListener('focus', onFocus);
    void refreshSessionTasks();
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    watchers -= 1;
    if (watchers > 0) return;
    window.removeEventListener('focus', onFocus);
    clearTimeout(timer);
    timer = undefined;
  };
}

/** Test hook: forget everything and read through `next` (the real calls when omitted). */
export function _resetSessionTaskActivityForTest(next: BackgroundTaskApi = backgroundTaskApi): void {
  generation += 1;
  clearTimeout(timer);
  timer = undefined;
  if (watchers > 0 && typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
  api = next;
  tasks = [];
  watchers = 0;
  turnsRunning = false;
  reading = queued = false;
  retries = 0;
  sessionTaskActivity.counts = {};
}
