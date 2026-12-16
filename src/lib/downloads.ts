/**
 * Downloads the main window's page starts (a media player's **Download**, a link with a
 * `download` attribute). Rust lets each one save to the Downloads folder and reports it as
 * `iris://download`; this module turns those events into the one note the interface shows.
 */
import { invokeCommand, isTauriRuntime, listenEvent, type TransportUnlistenFn } from './transport';

export const DOWNLOAD_EVENT = 'iris://download';

/** Payload of `iris://download`. `started` and the final event of one download share `id`. */
export interface DownloadEvent {
  id: number;
  state: 'started' | 'completed' | 'failed';
  fileName: string;
  /** Full path of the saved file; null while in progress and after a failure. */
  path: string | null;
  success: boolean;
}

export type DownloadNoticeTone = 'progress' | 'success' | 'error';

/** The one download note on screen. */
export interface DownloadNotice {
  id: number;
  tone: DownloadNoticeTone;
  text: string;
  /** Path **Show in folder** reveals; only for a saved file. */
  path: string | null;
}

/** A `started` note appears only when the download is still running after this long. */
export const DOWNLOAD_SLOW_MS = 700;
/** How long a finished note stays up (paused while the pointer or focus is on it). */
export const DOWNLOAD_SUCCESS_MS = 5000;
export const DOWNLOAD_FAILURE_MS = 8000;
/**
 * The webview does not always report the end of a download whose connection dropped (it
 * retries, then goes quiet), so a "Downloading…" note with no news leaves after this long.
 */
export const DOWNLOAD_PROGRESS_MS = 60_000;

export function describeDownload(event: DownloadEvent): DownloadNotice {
  const name = event.fileName.trim() || 'file';
  if (event.state === 'started') {
    return { id: event.id, tone: 'progress', text: `Downloading ${name}…`, path: null };
  }
  if (event.state === 'completed' && event.success) {
    return { id: event.id, tone: 'success', text: `Downloaded ${name}`, path: event.path };
  }
  return { id: event.id, tone: 'error', text: `Download failed: ${name}`, path: null };
}

/** Subscribe to the main window's downloads. Desktop app only; elsewhere a no-op. */
export async function listenDownloads(
  handler: (event: DownloadEvent) => void,
): Promise<TransportUnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listenEvent<DownloadEvent>(DOWNLOAD_EVENT, (event) => handler(event.payload));
}

/** Select a file a download of this run saved in the platform file manager. */
export async function revealDownload(path: string): Promise<void> {
  await invokeCommand<void>('reveal_download', { path });
}
