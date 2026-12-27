/**
 * IPC for attachments: the system file dialog, staging, the clipboard, screenshots, uploads to
 * a host on another computer, project file search, and sending a message with its chips.
 *
 * File content and gateway access tokens never pass through here. The webview names files by
 * path or id, and Rust reads, uploads and sends them.
 */
import { signedFetch } from './deviceSignIn';
import {
  hasBackendRuntime,
  invokeCommand,
  isTauriRuntime as isNativeTauriRuntime,
  isWebBackendRuntime,
  listenEvent,
  type TransportUnlistenFn as UnlistenFn,
} from './transport';
import type { SendItem } from './attachments';
import type { FolderStatus } from './projectFolder';
import type { HostCapabilities, SentImage, StagedAttachment } from './types';

export function isTauriRuntime(): boolean {
  return hasBackendRuntime();
}

const NEEDS_APP = 'Attachments need the Iris desktop app.';

function requireApp(): void {
  if (!hasBackendRuntime()) throw new Error(NEEDS_APP);
}

export interface StageError {
  name: string;
  path: string | null;
  code: string;
  message: string;
}

export interface StageOutcome {
  attachments: StagedAttachment[];
  /** Folders among the paths: not staged, referred to by path. */
  folders: string[];
  errors: StageError[];
}

const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];

/**
 * True when Iris is open in a browser and served by `iris-web`: files then come from the
 * browser's device and are sent to the server, since a path on this device means nothing there.
 */
export function attachesFromBrowser(): boolean {
  return isWebBackendRuntime();
}

/** Largest file the server takes from a browser (`MAX_DEVICE_UPLOAD_BYTES` in `web_server.rs`). */
export const MAX_DEVICE_UPLOAD_BYTES = 256 * 1024 * 1024;
/**
 * How many device files upload at once from a browser. Four keeps multi-file drops fast over
 * high-latency links without exhausting HTTP/1.1's six per-origin sockets (the event stream and
 * interactive commands share the same origin).
 */
const DEVICE_UPLOAD_CONCURRENCY = 4;

/**
 * Send files of the browser's device to the server to be staged, up to four at a time, keeping
 * going after one fails and preserving input order. The answer has the shape of `stagePaths`,
 * so the caller treats files from a phone and files picked in the desktop app alike.
 */
export async function uploadDeviceFiles(files: readonly File[], source: string): Promise<StageOutcome> {
  if (!attachesFromBrowser()) throw new Error(NEEDS_APP);
  const outcome: StageOutcome = { attachments: [], folders: [], errors: [] };
  if (files.length === 0) return outcome;
  type UploadResult = { attachment: StagedAttachment } | { error: StageError };
  const fail = (file: File, code: string, message: string): UploadResult => ({
    error: { name: file.name, path: null, code, message },
  });
  const uploadOne = async (file: File): Promise<UploadResult> => {
    if (file.size > MAX_DEVICE_UPLOAD_BYTES) {
      return fail(file, 'too_large', `"${file.name}" is too large to attach from this device (over 256 MB).`);
    }
    try {
      const query = new URLSearchParams({ name: file.name || 'attachment', source });
      const resp = await signedFetch(`/api/attachments/upload?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      const body: unknown = await resp.json().catch(() => null);
      if (resp.ok && body && typeof body === 'object' && 'id' in body) {
        return { attachment: body as StagedAttachment };
      }
      const message =
        body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : `"${file.name}" could not be sent to Iris (${resp.status}).`;
      return fail(file, 'upload_failed', message);
    } catch {
      // A folder dropped on the page arrives as a file that cannot be read.
      return fail(file, 'upload_failed', `"${file.name}" could not be sent to Iris. Check the connection and try again.`);
    }
  };
  if (files.length === 1) {
    const result = await uploadOne(files[0]);
    if ('attachment' in result) outcome.attachments.push(result.attachment);
    else outcome.errors.push(result.error);
    return outcome;
  }
  const results = new Array<UploadResult>(files.length);
  let nextIndex = 0;
  const workerCount = Math.min(DEVICE_UPLOAD_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const index = nextIndex++;
        results[index] = await uploadOne(files[index]);
      }
    }),
  );
  for (const result of results) {
    if ('attachment' in result) outcome.attachments.push(result.attachment);
    else outcome.errors.push(result.error);
  }
  return outcome;
}

/**
 * Open the system file dialog for one or more files. Resolves to the chosen paths; an empty
 * list when the dialog was cancelled.
 */
export async function pickFiles(imagesOnly: boolean): Promise<string[]> {
  if (!isNativeTauriRuntime()) throw new Error(NEEDS_APP);
  const { open } = await import('@tauri-apps/plugin-dialog');
  const picked = await open({
    multiple: true,
    directory: false,
    title: imagesOnly ? 'Attach photos or images' : 'Attach files',
    filters: imagesOnly ? [{ name: 'Images', extensions: IMAGE_EXTENSIONS }] : undefined,
  });
  if (!picked) return [];
  return (Array.isArray(picked) ? picked : [picked]).filter((p): p is string => typeof p === 'string' && p !== '');
}

export async function stagePaths(paths: string[], source: string): Promise<StageOutcome> {
  requireApp();
  return invokeCommand<StageOutcome>('attachments_stage_paths', { paths, source });
}

export async function stageText(name: string, text: string, source: string): Promise<StagedAttachment> {
  requireApp();
  return invokeCommand<StagedAttachment>('attachments_stage_text', { name, text, source });
}

export interface ClipboardContent {
  kind: 'files' | 'image' | 'text' | 'empty';
  attachments: StagedAttachment[];
  folders: string[];
  errors: StageError[];
  text: string | null;
}

/** Read the system clipboard: copied files, else a picture (staged under `imageName`), else text. */
export async function readClipboard(imageName: string): Promise<ClipboardContent> {
  requireApp();
  return invokeCommand<ClipboardContent>('attachments_read_clipboard', { imageName });
}

export interface CaptureTarget {
  kind: 'screen' | 'window';
  id: number;
  label: string;
  detail: string | null;
  width: number;
  height: number;
  primary: boolean;
}

export async function listCaptureTargets(): Promise<CaptureTarget[]> {
  requireApp();
  return invokeCommand<CaptureTarget[]>('attachments_capture_targets');
}

/** Capture a screen or window. Iris hides itself while the picture is taken. */
export async function captureTarget(target: Pick<CaptureTarget, 'kind' | 'id'>, name: string): Promise<StagedAttachment> {
  requireApp();
  return invokeCommand<StagedAttachment>('attachments_capture', { kind: target.kind, id: target.id, name });
}

export type AttachmentPreview =
  | { kind: 'image'; data_url: string }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'none' };

export async function previewAttachment(id: string): Promise<AttachmentPreview> {
  requireApp();
  return invokeCommand<AttachmentPreview>('attachments_preview', { id });
}

/** The staged files among `ids` that still exist. */
export async function lookupStaged(ids: string[]): Promise<StagedAttachment[]> {
  if (!isTauriRuntime() || ids.length === 0) return [];
  return invokeCommand<StagedAttachment[]>('attachments_lookup', { ids });
}

/** Forget a staged file: stops its upload and removes an uploaded copy from the host. */
export async function discardAttachment(id: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invokeCommand<void>('attachments_discard', { id });
}

/** Clear staged files no draft refers to. `keep` lists the ids still in use. */
export async function pruneAttachments(keep: string[]): Promise<void> {
  if (!isTauriRuntime()) return;
  await invokeCommand<void>('attachments_prune', { keep });
}

/** Copy a staged file to the agent's host. Progress arrives through `listenUploadProgress`. */
export async function uploadAttachment(agentId: string, id: string): Promise<StagedAttachment> {
  requireApp();
  return invokeCommand<StagedAttachment>('attachments_upload', { agentId, id });
}

export async function cancelUpload(id: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invokeCommand<void>('attachments_cancel_upload', { id });
}

export interface UploadProgress {
  id: string;
  sent: number;
  total: number;
}

export async function listenUploadProgress(handler: (progress: UploadProgress) => void): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<UploadProgress>('iris://attachment-progress', (event) => handler(event.payload));
}

const NO_CAPABILITIES: HostCapabilities = {
  local: false,
  reachable: false,
  bridge: false,
  uploads: false,
  maxUploadBytes: null,
  projectFiles: false,
  visionLookup: false,
  steerAttachments: false,
};

export async function getHostCapabilities(agentId: string): Promise<HostCapabilities> {
  if (!isTauriRuntime()) return NO_CAPABILITIES;
  return invokeCommand<HostCapabilities>('attachments_capabilities', { agentId });
}

/** Whether the model accepts pictures; null when the host cannot tell. */
export async function getModelVision(agentId: string, provider: string, model: string): Promise<boolean | null> {
  if (!isTauriRuntime() || !provider || !model) return null;
  return invokeCommand<boolean | null>('attachments_model_vision', { agentId, provider, model });
}

export interface ProjectEntry {
  /** Path below the project folder, with forward slashes. */
  path: string;
  name: string;
  kind: 'file' | 'folder';
  size: number | null;
  /** Full path on the host the project folder is on. */
  hostPath: string;
}

export interface ProjectFilesOutcome {
  status: FolderStatus;
  message: string | null;
  root: string;
  entries: ProjectEntry[];
  truncated: boolean;
}

export async function searchProjectFiles(
  agentId: string,
  root: string,
  query: string,
  limit = 200,
  showHidden = false,
): Promise<ProjectFilesOutcome> {
  requireApp();
  return invokeCommand<ProjectFilesOutcome>('search_project_files', { agentId, root, query, limit, showHidden });
}

export interface SendTurnRequest {
  /** The body of the run request without its `input`. */
  body: Record<string, unknown>;
  text: string;
  items: SendItem[];
  /** The session's project folder; `@file:` mentions are resolved in it. */
  cwd: string | null;
  idempotencyKey: string | null;
  /** Set for a request a live voice call hands off: the spoken exchange, for the model only. */
  voiceContext?: string | null;
  /** With `voiceContext`: the words corrected a turn that had ended, and the voice already
   *  answered them aloud. */
  voiceAside?: boolean;
}

export interface SendTurnResult {
  runId: string;
  status: string;
  /** The message text exactly as sent. */
  inputText: string;
  images: SentImage[];
}

/** Start a run. Rust builds the message from the typed text and the chips and sends it. */
export async function sendTurn(agentId: string, request: SendTurnRequest): Promise<SendTurnResult> {
  requireApp();
  return invokeCommand<SendTurnResult>('send_turn', { agentId, request });
}

export interface StoredImage {
  path: string;
  hash: string | null;
  thumbnail: string | null;
}

/** Thumbnails for the pictures stored messages name by path. */
export async function getSentImageThumbnails(agentId: string, paths: string[]): Promise<StoredImage[]> {
  if (!isTauriRuntime() || paths.length === 0) return [];
  return invokeCommand<StoredImage[]>('sent_image_thumbnails', { agentId, paths });
}

/** The larger view of a sent picture, as a `data:` URL, or null when Iris has no copy. */
export async function getSentImagePreview(hash: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invokeCommand<string | null>('sent_image_preview', { hash });
}
