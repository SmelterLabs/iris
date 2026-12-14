import { describeControlFailure, describeUnsupportedSource, taskKey, type BackgroundTaskApi } from './backgroundTasks';
import { confirmDialog, quoteSubject } from './confirmDialog.svelte';
import type { BackgroundTask, BackgroundTaskAction } from './types';

/** Each task surface keeps its own pending actions and failures. */
export function taskControls(
  client: () => BackgroundTaskApi,
  replaceTask: (task: BackgroundTask) => void,
  refresh: () => void,
) {
  let busy = $state<Record<string, BackgroundTaskAction>>({});
  let errors = $state<Record<string, string>>({});

  async function control(task: BackgroundTask, action: BackgroundTaskAction) {
    const key = taskKey(task);
    if (busy[key]) return;
    if (action === 'stop') {
      const confirmed = await confirmDialog({
        title: 'Stop background task?',
        message: `${quoteSubject(task.label, 'This task')} is ${
          task.status === 'paused' ? 'paused' : 'still running'
        } for ${task.agentName}.`,
        detail:
          'The process and everything it started are terminated. Work it has not saved is lost, and it cannot be resumed.',
        confirmLabel: 'Stop task',
        destructive: true,
      });
      if (!confirmed) return;
    }
    busy = { ...busy, [key]: action };
    const { [key]: _cleared, ...restErrors } = errors;
    errors = restErrors;
    try {
      const result = await client().control(task.agentId, task.id, action);
      const failure = !result.supported
        ? describeUnsupportedSource({ reason: result.reason, message: result.message || null }).body
        : describeControlFailure(result);
      if (failure) errors = { ...errors, [key]: failure };
      if (result.task) replaceTask(result.task);
    } catch (err) {
      errors = { ...errors, [key]: err instanceof Error ? err.message : String(err) };
    } finally {
      const { [key]: _done, ...restBusy } = busy;
      busy = restBusy;
      refresh();
    }
  }

  return {
    control,
    get busy() { return busy; },
    get errors() { return errors; },
    clearErrors() { errors = {}; },
  };
}
