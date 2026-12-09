/**
 * IPC for the folder chooser: the system folder dialog, folder checks, the listing behind the
 * in-app browser, the remembered start folder, and folders dropped onto the window.
 *
 * Gateway access tokens never pass through here: Rust attaches them when it asks a host.
 */
import { invoke } from '@tauri-apps/api/core';
import type { UnlistenFn } from '@tauri-apps/api/event';
import { parentFolder, type FolderCheck, type FolderListingOutcome } from './projectFolder';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const NEEDS_APP = 'Choosing a folder needs the Iris desktop app.';

/** The folder the chooser last picked from for this host (null host: this computer). */
export async function getFolderStartDir(hostId: string | null): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('get_folder_start_dir', { hostId });
}

/** Remember the folder that holds `chosen`, so the chooser opens there next time. */
export async function rememberFolderParent(hostId: string | null, chosen: string): Promise<void> {
  const folder = parentFolder(chosen) ?? chosen;
  if (!isTauriRuntime() || !folder.trim()) return;
  try {
    await invoke<void>('remember_folder_start_dir', { hostId, folder });
  } catch {
    // Only a convenience: a failed save must not get in the way of choosing a folder.
  }
}

/**
 * Open the system folder dialog, starting in the folder last picked from. Resolves to the
 * chosen folder, or null when the dialog was cancelled.
 */
export async function pickLocalFolder(hostId: string | null, title: string): Promise<string | null> {
  if (!isTauriRuntime()) throw new Error(NEEDS_APP);
  const { open } = await import('@tauri-apps/plugin-dialog');
  const defaultPath = (await getFolderStartDir(hostId).catch(() => null)) ?? undefined;
  const picked = await open({ directory: true, multiple: false, title, defaultPath });
  if (typeof picked !== 'string' || !picked.trim()) return null;
  void rememberFolderParent(hostId, picked);
  return picked;
}

/** Check that a folder exists and is a folder, on the host it lives on (null: this computer). */
export async function inspectFolder(hostId: string | null, path: string): Promise<FolderCheck> {
  if (!isTauriRuntime()) throw new Error(NEEDS_APP);
  return invoke<FolderCheck>('inspect_folder', { hostId, path });
}

/** Sub-folders of a folder on another computer. An empty path means that host's home folder. */
export async function listHostFolders(
  hostId: string,
  path: string,
  showHidden: boolean,
): Promise<FolderListingOutcome> {
  if (!isTauriRuntime()) throw new Error(NEEDS_APP);
  return invoke<FolderListingOutcome>('list_host_folders', { hostId, path, showHidden });
}

export type FolderDropEvent =
  /** Something is being dragged over the window; `x`/`y` are CSS pixels in the viewport. */
  | { type: 'over'; x: number; y: number }
  | { type: 'drop'; x: number; y: number; paths: string[] }
  | { type: 'leave' };

/**
 * Follow files and folders dragged onto the window from the system file manager. The webview
 * hands these over with their full paths, which a browser drop event does not carry.
 */
export async function listenFolderDrops(
  handler: (event: FolderDropEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  return getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === 'leave') {
      handler({ type: 'leave' });
      return;
    }
    // Positions arrive in physical pixels.
    const scale = window.devicePixelRatio || 1;
    const x = payload.position.x / scale;
    const y = payload.position.y / scale;
    if (payload.type === 'drop') handler({ type: 'drop', x, y, paths: payload.paths });
    else handler({ type: 'over', x, y });
  });
}
