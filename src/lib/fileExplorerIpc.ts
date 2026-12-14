/**
 * IPC wrappers of the Files tab. The backend lists a folder from disk for an agent on this
 * computer and through the optional gateway plugin for an agent on another one.
 */
import { searchProjectFiles } from './attachmentsIpc';
import {
  failedListing,
  type DirListing,
  type FoundEntry,
  type GitStatusOutcome,
} from './fileExplorer';
import { hasBackendRuntime, invokeCommand, isTauriRuntime } from './transport';

/** Most matches a filter lists. */
export const FILTER_RESULT_LIMIT = 200;

export interface FilterOutcome {
  ok: boolean;
  entries: FoundEntry[];
  /** True when there are more matches than are listed. */
  truncated: boolean;
  message: string | null;
}

/** Everything the Files tab asks the backend for. Replaced in tests. */
export interface FileExplorerBackend {
  /** One folder, one level deep. Never rejects: a failure is a listing with a status. */
  list(agentId: string, path: string): Promise<DirListing>;
  /** The changed files below a folder. Never rejects: a failure is `unavailable`. */
  gitStatus(agentId: string, path: string): Promise<GitStatusOutcome>;
  /** Files and folders below `root` whose path contains every word of `query`. */
  search(agentId: string, root: string, query: string): Promise<FilterOutcome>;
  /** Open a folder, or select a chat target on the specified host. Desktop only. */
  openFolder: ((
    agentId: string,
    path: string,
    selection?: { selectHostId: string; base: string | null },
  ) => Promise<void>) | null;
}

function errorText(err: unknown): string {
  return typeof err === 'string' ? err : err instanceof Error ? err.message : '';
}

export const fileExplorerBackend: FileExplorerBackend = {
  async list(agentId, path) {
    if (!hasBackendRuntime()) {
      return failedListing('error', path, 'Listing files needs the Iris app or an Iris web server.');
    }
    try {
      return await invokeCommand<DirListing>('list_workspace_dir', { agentId, path });
    } catch (err) {
      return failedListing(
        'error',
        path,
        errorText(err) || 'Something went wrong while reading this folder.',
      );
    }
  },

  async gitStatus(agentId, path) {
    if (!hasBackendRuntime()) return { status: 'unavailable', entries: [], truncated: false };
    try {
      return await invokeCommand<GitStatusOutcome>('workspace_git_status', { agentId, path });
    } catch {
      return { status: 'unavailable', entries: [], truncated: false };
    }
  },

  async search(agentId, root, query) {
    try {
      // Dot files are listed in the tree, so the filter finds them too.
      const outcome = await searchProjectFiles(agentId, root, query, FILTER_RESULT_LIMIT, true);
      if (outcome.status !== 'ok') {
        return {
          ok: false,
          entries: [],
          truncated: false,
          message: outcome.message || 'This folder could not be searched.',
        };
      }
      return { ok: true, entries: outcome.entries, truncated: outcome.truncated, message: null };
    } catch (err) {
      return {
        ok: false,
        entries: [],
        truncated: false,
        message: errorText(err) || 'This folder could not be searched.',
      };
    }
  },

  openFolder: isTauriRuntime()
    ? (agentId, path, selection) => invokeCommand<void>('open_workspace_folder', { agentId, path, ...selection })
    : null,
};
