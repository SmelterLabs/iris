/**
 * IPC wrappers for the Changes tab: the changed files of a session's repository, the diff of
 * one of them, and the scratchpad note of a project. The backend asks git on this computer
 * for a local agent and the optional gateway plugin for an agent on another one; notes are
 * always kept in the config folder of the computer Iris runs on.
 */
import {
  failedChanges,
  type ChangeDiff,
  type ChangedFile,
  type SessionChanges,
} from './changes';
import { hasBackendRuntime, invokeCommand } from './transport';

export interface ChangesApi {
  loadChanges(agentId: string, cwd: string | null): Promise<SessionChanges>;
  loadDiff(agentId: string, root: string, file: ChangedFile): Promise<ChangeDiff>;
  /** The note's text; empty for a note that was never written. Rejects when it cannot be read. */
  loadNote(projectId: string): Promise<string>;
  saveNote(projectId: string, text: string): Promise<void>;
}

const NO_BACKEND = 'This needs the Iris app or an Iris web server.';

export function errorText(err: unknown, fallback: string): string {
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  return text.trim() || fallback;
}

export const changesApi: ChangesApi = {
  async loadChanges(agentId, cwd) {
    if (!hasBackendRuntime()) return failedChanges('error', NO_BACKEND);
    try {
      return await invokeCommand<SessionChanges>('get_session_changes', { agentId, cwd });
    } catch (err) {
      return failedChanges('error', errorText(err, 'Something went wrong while asking git for the changes.'));
    }
  },

  async loadDiff(agentId, root, file) {
    const failed = (reason: string): ChangeDiff => ({
      status: 'error',
      path: file.path,
      diff: null,
      reason,
    });
    if (!hasBackendRuntime()) return failed(NO_BACKEND);
    try {
      return await invokeCommand<ChangeDiff>('get_session_change_diff', {
        agentId,
        root,
        path: file.path,
        oldPath: file.oldPath,
        untracked: file.kind === 'untracked',
      });
    } catch (err) {
      return failed(errorText(err, 'This diff could not be read.'));
    }
  },

  async loadNote(projectId) {
    if (!hasBackendRuntime()) throw new Error(NO_BACKEND);
    return invokeCommand<string>('get_project_note', { projectId });
  },

  async saveNote(projectId, text) {
    if (!hasBackendRuntime()) throw new Error(NO_BACKEND);
    await invokeCommand<null>('save_project_note', { projectId, text });
  },
};
