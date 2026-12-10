/**
 * IPC wrapper for reading a file for the Artifacts tab. The backend reads from disk for an
 * agent on this computer and through the optional gateway plugin for an agent on another one.
 */
import { failedPreview, type ArtifactItem, type FilePreview } from './artifacts';
import { mediaBasename } from './inlineMedia';
import { hasBackendRuntime, invokeCommand } from './transport';

export type ArtifactLoader = (
  agentId: string,
  path: string,
  base: string | null,
) => Promise<FilePreview>;

export const previewWorkspaceFile: ArtifactLoader = async (agentId, path, base) => {
  const item: Pick<ArtifactItem, 'name' | 'path'> = { name: mediaBasename(path), path };
  if (!hasBackendRuntime()) {
    return failedPreview('error', item, 'Reading files needs the Iris app or an Iris web server.');
  }
  try {
    return await invokeCommand<FilePreview>('preview_workspace_file', { agentId, path, base });
  } catch (err) {
    const reason = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
    return failedPreview('error', item, reason || 'Something went wrong while reading this file.');
  }
};
