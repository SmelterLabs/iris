/**
 * IPC wrappers for reading a file for the Artifacts tab and for taking it out of the tab. The
 * backend reads from disk for an agent on this computer and through the optional gateway
 * plugin for an agent on another one.
 */
import { failedPreview, type ArtifactItem, type FilePreview } from './artifacts';
import { mediaBasename } from './inlineMedia';
import { startDownload } from './saveFile';
import { hasBackendRuntime, invokeCommand, isTauriRuntime } from './transport';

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

/**
 * Register an HTML artifact on the local loopback preview server in the desktop app so its
 * scripts run inside a sandboxed iframe without inheriting the desktop webview's CSP.
 * Returns `null` outside the desktop app or if registration fails (caller falls back to `srcdoc`).
 */
export async function createHtmlPreviewUrl(html: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invokeCommand<string>('create_html_preview_url', { html });
  } catch {
    return null;
  }
}

/** What the viewer's buttons do with a file outside the tab. Each rejects with a sentence. */
export interface ArtifactFileActions {
  /** Open a web page of this computer in the default browser. Desktop app only. */
  openInBrowser: ((agentId: string, path: string, base: string | null) => Promise<void>) | null;
  /** Select a file of this computer in the file manager. Desktop app only. */
  reveal:
    | ((agentId: string, path: string, base: string | null, hostId: string) => Promise<void>)
    | null;
  /** Save a copy of a file of any host, in the browser or the desktop app. */
  download: (agentId: string, path: string, base: string | null) => Promise<void>;
}

export const artifactFileActions: ArtifactFileActions = {
  openInBrowser: isTauriRuntime()
    ? (agentId, path, base) => invokeCommand<void>('open_page_in_browser', { agentId, path, base })
    : null,
  reveal: isTauriRuntime()
    ? (agentId, path, base, hostId) =>
        invokeCommand<void>('open_workspace_folder', { agentId, path, base, selectHostId: hostId })
    : null,
  async download(agentId, path, base) {
    const offered = await invokeCommand<{ url: string; name: string }>('download_workspace_file', {
      agentId,
      path,
      base,
    });
    startDownload(offered.url, offered.name);
  },
};
