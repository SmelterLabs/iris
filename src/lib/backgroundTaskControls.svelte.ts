import { describeControlFailure, describeUnsupportedSource, displayTaskLabel, taskKey, type BackgroundTaskApi } from './backgroundTasks';
import { confirmDialog, quoteSubject } from './confirmDialog.svelte';
import { refreshSessionTasks } from './sessionTaskActivity.svelte';
import type { BackgroundTask, BackgroundTaskAction } from './types';

/** Each task surface keeps its own pending actions and failures. */
export function taskControls(
  client: () => BackgroundTaskApi,
  replaceTask: (task: BackgroundTask) => void,
  refresh: () => void,
  rows: () => readonly BackgroundTask[],
  stale: () => ReadonlySet<string>,
) {
  let generation = 0;
  let busy = $state<Record<string, BackgroundTaskAction>>({});
  let errors = $state<Record<string, string>>({});

  async function control(task: BackgroundTask, action: BackgroundTaskAction) {
    const key = taskKey(task);
    const mine = generation;
    const current = () => {
      if (stale().has(key)) return false;
      const row = rows().find((item) => taskKey(item) === key);
      if (!row || row.agentId !== task.agentId || row.startedAt !== task.startedAt ||
          row.status !== task.status) return false;
      return action === 'stop' ? row.canStop : action === 'pause' ? row.canPause : row.canResume;
    };
    if (busy[key] || !current()) return;
    if (action === 'stop') {
      const confirmed = await confirmDialog({
        title: 'Stop background task?',
        message: `${quoteSubject(displayTaskLabel(task), 'This task')} is ${
          task.status === 'paused' ? 'paused' : 'still running'
        } for ${task.agentName}.`,
        detail:
          'The process and everything it started are terminated. Work it has not saved is lost, and it cannot be resumed.',
        confirmLabel: 'Stop task',
        destructive: true,
      });
      if (!confirmed || mine !== generation || !current()) return;
    }
    busy = { ...busy, [key]: action };
    const { [key]: _cleared, ...restErrors } = errors;
    errors = restErrors;
    try {
      const result = await client().control(task.agentId, task.id, action);
      if (mine !== generation) return;
      const failure = !result.supported
        ? describeUnsupportedSource({ reason: result.reason, message: result.message || null }).body
        : describeControlFailure(result);
      if (failure) errors = { ...errors, [key]: failure };
      if (result.task && current()) replaceTask(result.task);
    } catch (err) {
      if (mine === generation) errors = { ...errors, [key]: err instanceof Error ? err.message : String(err) };
    } finally {
      // The session list's marks follow the change at once, not at their next poll.
      void refreshSessionTasks();
      if (mine === generation) {
        const { [key]: _done, ...restBusy } = busy;
        busy = restBusy;
        refresh();
      }
    }
  }

  return {
    control,
    get busy() { return busy; },
    get errors() { return errors; },
    reset() { generation++; errors = {}; busy = {}; },
  };
}
