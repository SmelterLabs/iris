/**
 * Background tasks as the interface shows them: the long-running commands an agent started in
 * the background (a dev server, a test run, a build).
 *
 * This module holds the pure parts shared by the rail's task list, its output viewer and the
 * gateway restart guard. The wire types are in `types.ts`, the calls in `ipc.ts`.
 */
import {
  controlBackgroundTask,
  getBackgroundTaskOutput,
  listAllBackgroundTasks,
  listBackgroundTasks,
} from './ipc';
import { describeBackgroundTask } from './plainActivity';
import type {
  BackgroundTask,
  BackgroundTaskAction,
  BackgroundTaskControlResult,
  BackgroundTaskList,
  BackgroundTaskOutput,
  BackgroundTaskOutputOptions,
  BackgroundTaskSource,
} from './types';

/** The plain-language title shown for a background task (honors `# ...` comment labels). */
export const displayTaskLabel = describeBackgroundTask;

/** The calls a task surface makes; injectable in tests. */
export interface BackgroundTaskApi {
  list: (
    agentId: string,
    options?: { sessionId?: string | null; includeExited?: boolean },
  ) => Promise<BackgroundTaskList>;
  listAll: (options?: { includeExited?: boolean }) => Promise<BackgroundTaskList>;
  output: (
    agentId: string,
    taskId: string,
    options?: BackgroundTaskOutputOptions,
  ) => Promise<BackgroundTaskOutput>;
  control: (
    agentId: string,
    taskId: string,
    action: BackgroundTaskAction,
  ) => Promise<BackgroundTaskControlResult>;
}

export const backgroundTaskApi: BackgroundTaskApi = {
  list: (agentId, options) => listBackgroundTasks(agentId, options),
  listAll: (options) => listAllBackgroundTasks(options),
  output: (agentId, taskId, options) => getBackgroundTaskOutput(agentId, taskId, options),
  control: (agentId, taskId, action) => controlBackgroundTask(agentId, taskId, action),
};

/** Which tasks the list shows: those of the open chat, or those of every agent. */
export type BackgroundTaskScope = 'chat' | 'all';

/** How often the list is read again while a task in it is running and the list is on screen. */
export const TASK_LIST_POLL_MS = 5000;
/** How often an open output view asks for new output while its task is running. */
export const TASK_OUTPUT_POLL_MS = 2000;
/** Lines of output asked for when a view opens or is refreshed. */
export const TASK_OUTPUT_TAIL_LINES = 300;
/** Output kept on screen; older text is dropped from the top. */
export const TASK_OUTPUT_KEEP_CHARS = 200_000;
/** Target size of each line-aligned DOM block rendered by the output viewer. */
export const TASK_OUTPUT_CHUNK_CHARS = 8_192;

/** A task id is unique per gateway only. */
export function taskKey(task: Pick<BackgroundTask, 'hostId' | 'id'>): string {
  return `${task.hostId}:${task.id}`;
}

// A partial reply can confirm an exit even while another source is reconnecting.
// Keep only missing rows from incomplete sources, never from a removed profile.
export function reconcileTaskRows(previous: BackgroundTask[], answer: BackgroundTaskList) {
  const fresh = new Map(answer.tasks.map((task) => [taskKey(task), task]));
  const incomplete = answer.sources.filter((source) =>
    source.truncated || source.reason === 'connecting' || source.reason === 'gateway_unavailable' ||
    source.reason === 'process_registry_failed',
  );
  const stale = new Set<string>();
  const tasks: BackgroundTask[] = [];
  for (const old of previous) {
    const key = taskKey(old);
    const next = fresh.get(key);
    if (next) {
      tasks.push(next);
      fresh.delete(key);
      continue;
    }
    if (incomplete.some((s) => s.hostId === old.hostId && s.agentId === old.agentId)) {
      tasks.push(old);
      stale.add(key);
    }
  }
  return { tasks: [...fresh.values(), ...tasks], stale };
}

/** Running or paused: the process still exists. */
export function isTaskActive(task: Pick<BackgroundTask, 'status'>): boolean {
  return task.status === 'running' || task.status === 'paused';
}

export function activeTasks(tasks: readonly BackgroundTask[]): BackgroundTask[] {
  return tasks.filter(isTaskActive);
}

/** `42s`, `3m 05s`, `2h 07m`, `3d 4h`; an em dash when the time is unknown. */
export function formatTaskElapsed(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  if (mins < 60) return `${mins}m ${String(total % 60).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${String(mins % 60).padStart(2, '0')}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * The run time of a task at `nowMs`. The gateway's own figure is taken as it was when the list
 * was read (`fetchedAtMs`) and a task that is still going is advanced from there, so the
 * figure does not depend on this computer's clock agreeing with the gateway's.
 */
export function taskElapsedSecs(
  task: Pick<BackgroundTask, 'status' | 'elapsedSecs'>,
  fetchedAtMs: number,
  nowMs: number,
): number | null {
  if (task.elapsedSecs == null) return null;
  if (!isTaskActive(task)) return task.elapsedSecs;
  return task.elapsedSecs + Math.max(0, Math.floor((nowMs - fetchedAtMs) / 1000));
}

export type TaskTone = 'running' | 'paused' | 'done' | 'failed' | 'stopped';

/** The short state shown on a task's row, and the tone it is shown in. */
export function describeTaskStatus(
  task: Pick<BackgroundTask, 'status' | 'exitCode' | 'completionReason'>,
): { label: string; tone: TaskTone } {
  if (task.status === 'running') return { label: 'Running', tone: 'running' };
  if (task.status === 'paused') return { label: 'Paused', tone: 'paused' };
  if (task.status === 'killed') return { label: 'Stopped', tone: 'stopped' };
  if (task.completionReason === 'lost') return { label: 'Lost', tone: 'failed' };
  if (task.exitCode == null) return { label: 'Ended', tone: 'done' };
  return task.exitCode === 0
    ? { label: 'Finished', tone: 'done' }
    : { label: `Failed (exit ${task.exitCode})`, tone: 'failed' };
}

/** `2 running`, `1 running · 1 paused`, `3 finished`, or an empty string for no tasks. */
export function summarizeTasks(tasks: readonly BackgroundTask[]): string {
  const running = tasks.filter((t) => t.status === 'running').length;
  const paused = tasks.filter((t) => t.status === 'paused').length;
  const finished = tasks.length - running - paused;
  const parts: string[] = [];
  if (running) parts.push(`${running} running`);
  if (paused) parts.push(`${paused} paused`);
  if (finished && parts.length === 0) parts.push(`${finished} finished`);
  return parts.join(' · ');
}

/** Full header summary for the floating background tasks pane. */
export function taskPaneSummary(tasks: readonly BackgroundTask[]): string {
  const detail = summarizeTasks(tasks);
  return detail ? `Background tasks · ${detail}` : 'Background tasks';
}

/** Why a source cannot list tasks, as one sentence for the user. */
export function describeUnsupportedSource(
  source: Pick<BackgroundTaskSource, 'reason' | 'message'>,
): { title: string; body: string } {
  switch (source.reason) {
    case 'legacy_http_api':
      return {
        title: 'Session connection required',
        body: 'This host is connected over the HTTP API. Background tasks can be seen and controlled on hosts that use the Hermes session connection.',
      };
    case 'bridge_missing':
      return {
        title: 'Gateway plugin required',
        body: 'This gateway does not have a current iris-gateway-bridge plugin. Sync the plugin and restart the gateway to see background tasks.',
      };
    case 'process_registry_unavailable':
    case 'process_registry_failed':
      return {
        title: 'Not supported by this Hermes version',
        body: source.message || 'This Hermes version does not expose its background tasks.',
      };
    case 'connecting':
      return {
        title: 'Connecting',
        body: 'Iris is still connecting to this gateway. Background tasks appear once it is connected.',
      };
    default:
      return {
        title: 'Gateway not answering',
        body: source.message || 'The gateway did not answer the request for its background tasks.',
      };
  }
}

/**
 * The sources worth a note under a list that shows other agents' tasks: those that cannot
 * list tasks for a lasting reason. One that is only still connecting is left out.
 */
export function lastingUnsupportedSources(list: BackgroundTaskList | null): BackgroundTaskSource[] {
  return (list?.sources ?? []).filter((s) => !s.supported && s.reason !== 'connecting');
}

/** Append new output, keeping at most `TASK_OUTPUT_KEEP_CHARS` and whole lines at the top. */
export function appendTaskOutput(shown: string, added: string): { text: string; cut: boolean } {
  const text = shown + added;
  if (text.length <= TASK_OUTPUT_KEEP_CHARS) return { text, cut: false };
  const from = text.length - TASK_OUTPUT_KEEP_CHARS;
  const lineStart = text.indexOf('\n', from);
  return { text: text.slice(lineStart === -1 ? from : lineStart + 1), cut: true };
}

/** Shown in the output where the gateway left out part of what a task wrote between two reads. */
export const TASK_OUTPUT_GAP_MARKER = '… some output is not shown here …';

/**
 * Join output that follows a gap: what the gateway returned is only the end of what was
 * written since the last read, so a marker on its own line says where the rest is missing.
 */
export function withOutputGap(shown: string, added: string): string {
  if (!shown) return added;
  return `${shown}${shown.endsWith('\n') ? '' : '\n'}${TASK_OUTPUT_GAP_MARKER}\n${added}`;
}

export interface TaskOutputChunk {
  readonly id: number;
  readonly text: string;
}

export interface TaskOutputBuffer {
  readonly chunks: readonly TaskOutputChunk[];
  readonly totalChars: number;
  readonly nextId: number;
}

function splitLineAligned(text: string, targetChars: number): string[] {
  if (!text) return [];
  if (text.length <= targetChars) return [text];
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (text.length - start <= targetChars) {
      parts.push(text.slice(start));
      break;
    }
    const nl = text.indexOf('\n', start + targetChars);
    if (nl === -1) {
      parts.push(text.slice(start));
      break;
    }
    parts.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return parts;
}

/** Build a line-aligned chunk buffer from a fresh output snapshot. */
export function createTaskOutputBuffer(
  initial = '',
  chunkChars = TASK_OUTPUT_CHUNK_CHARS,
): TaskOutputBuffer {
  if (!initial) return { chunks: [], totalChars: 0, nextId: 0 };
  const parts = splitLineAligned(initial, chunkChars);
  return {
    chunks: parts.map((text, id) => ({ id, text })),
    totalChars: initial.length,
    nextId: parts.length,
  };
}

/**
 * Append new output to a chunked buffer while keeping completed historical chunks immutable
 * and preserving the exact line-boundary head-trimming semantics of `appendTaskOutput`.
 */
export function appendTaskOutputBuffer(
  current: TaskOutputBuffer,
  added: string,
  options?: { gap?: boolean; maxChars?: number; chunkChars?: number },
): { buffer: TaskOutputBuffer; cut: boolean } {
  if (!added) return { buffer: current, cut: false };
  const maxChars = options?.maxChars ?? TASK_OUTPUT_KEEP_CHARS;
  const chunkChars = options?.chunkChars ?? TASK_OUTPUT_CHUNK_CHARS;
  const chunks = current.chunks.slice();
  let nextId = current.nextId;

  const incoming =
    options?.gap && chunks.length > 0
      ? `${chunks[chunks.length - 1].text.endsWith('\n') ? '' : '\n'}${TASK_OUTPUT_GAP_MARKER}\n${added}`
      : added;

  let rem = incoming;
  if (chunks.length > 0) {
    const last = chunks[chunks.length - 1];
    if (!last.text.endsWith('\n')) {
      // Never break a single line across two block elements.
      const firstNl = rem.indexOf('\n');
      if (firstNl === -1 || last.text.length + rem.length <= chunkChars) {
        chunks[chunks.length - 1] = { id: last.id, text: last.text + rem };
        rem = '';
      } else {
        const room = chunkChars - last.text.length;
        const splitNl = room > firstNl ? rem.indexOf('\n', room) : firstNl;
        const cutAt = splitNl === -1 ? rem.length : splitNl + 1;
        chunks[chunks.length - 1] = { id: last.id, text: last.text + rem.slice(0, cutAt) };
        rem = rem.slice(cutAt);
      }
    } else if (last.text.length < chunkChars && last.text.length + rem.length <= chunkChars) {
      chunks[chunks.length - 1] = { id: last.id, text: last.text + rem };
      rem = '';
    }
  }

  if (rem) {
    for (const part of splitLineAligned(rem, chunkChars)) {
      chunks.push({ id: nextId++, text: part });
    }
  }

  let totalChars = current.totalChars + incoming.length;
  if (totalChars <= maxChars) {
    return { buffer: { chunks, totalChars, nextId }, cut: false };
  }

  let drop = totalChars - maxChars;
  while (chunks.length > 0 && drop >= chunks[0].text.length) {
    drop -= chunks[0].text.length;
    totalChars -= chunks[0].text.length;
    chunks.shift();
  }

  if (chunks.length > 0) {
    let found = false;
    for (let i = 0; i < chunks.length; i += 1) {
      const nl = chunks[i].text.indexOf('\n', i === 0 ? drop : 0);
      if (nl !== -1) {
        for (let k = 0; k < i; k += 1) totalChars -= chunks[k].text.length;
        if (i > 0) chunks.splice(0, i);
        const cutAt = nl + 1;
        totalChars -= cutAt;
        if (cutAt >= chunks[0].text.length) {
          chunks.shift();
        } else {
          chunks[0] = { id: chunks[0].id, text: chunks[0].text.slice(cutAt) };
        }
        found = true;
        break;
      }
    }
    if (!found) {
      totalChars -= drop;
      chunks[0] = { id: chunks[0].id, text: chunks[0].text.slice(drop) };
    }
  }

  return { buffer: { chunks, totalChars, nextId }, cut: true };
}

/** The result of a control call as a message for the user, or null when it simply worked. */
export function describeControlFailure(result: BackgroundTaskControlResult): string | null {
  if (result.ok) return null;
  if (result.message) return result.message;
  switch (result.code) {
    case 'not_found':
      return 'The gateway no longer knows this task.';
    case 'unsupported':
      return 'This gateway cannot do that for this task.';
    default:
      return `The gateway could not ${result.action} the task.`;
  }
}
