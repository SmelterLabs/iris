/**
 * IPC for attachments: the system file dialog, staging, the clipboard, screenshots, uploads to
 * a host on another computer, project file search, and sending a message with its chips.
 *
 * File content and gateway access tokens never pass through here. The webview names files by
 * path or id, and Rust reads, uploads and sends them.
 */
import { invoke } from '@tauri-apps/api/core';
import type { UnlistenFn } from '@tauri-apps/api/event';
import type { SendItem } from './attachments';
import type { FolderStatus } from './projectFolder';
import type { HostCapabilities, SentImage, StagedAttachment } from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const NEEDS_APP = 'Attachments need the Iris desktop app.';

function requireApp(): void {
  if (!isTauriRuntime()) throw new Error(NEEDS_APP);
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
 * Open the system file dialog for one or more files. Resolves to the chosen paths; an empty
 * list when the dialog was cancelled.
 */
export async function pickFiles(imagesOnly: boolean): Promise<string[]> {
  requireApp();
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
  return invoke<StageOutcome>('attachments_stage_paths', { paths, source });
}

export async function stageText(name: string, text: string, source: string): Promise<StagedAttachment> {
  requireApp();
  return invoke<StagedAttachment>('attachments_stage_text', { name, text, source });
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
  return invoke<ClipboardContent>('attachments_read_clipboard', { imageName });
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
  return invoke<CaptureTarget[]>('attachments_capture_targets');
}

/** Capture a screen or window. Iris hides itself while the picture is taken. */
export async function captureTarget(target: Pick<CaptureTarget, 'kind' | 'id'>, name: string): Promise<StagedAttachment> {
  requireApp();
  return invoke<StagedAttachment>('attachments_capture', { kind: target.kind, id: target.id, name });
}

export type AttachmentPreview =
  | { kind: 'image'; data_url: string }
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'none' };

export async function previewAttachment(id: string): Promise<AttachmentPreview> {
  requireApp();
  return invoke<AttachmentPreview>('attachments_preview', { id });
}

/** The staged files among `ids` that still exist. */
export async function lookupStaged(ids: string[]): Promise<StagedAttachment[]> {
  if (!isTauriRuntime() || ids.length === 0) return [];
  return invoke<StagedAttachment[]>('attachments_lookup', { ids });
}

/** Forget a staged file: stops its upload and removes an uploaded copy from the host. */
export async function discardAttachment(id: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke<void>('attachments_discard', { id });
}

/** Clear staged files no draft refers to. `keep` lists the ids still in use. */
export async function pruneAttachments(keep: string[]): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke<void>('attachments_prune', { keep });
}

/** Copy a staged file to the agent's host. Progress arrives through `listenUploadProgress`. */
export async function uploadAttachment(agentId: string, id: string): Promise<StagedAttachment> {
  requireApp();
  return invoke<StagedAttachment>('attachments_upload', { agentId, id });
}

export async function cancelUpload(id: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke<void>('attachments_cancel_upload', { id });
}

export interface UploadProgress {
  id: string;
  sent: number;
  total: number;
}

export async function listenUploadProgress(handler: (progress: UploadProgress) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  return listen<UploadProgress>('iris://attachment-progress', (event) => handler(event.payload));
}

const NO_CAPABILITIES: HostCapabilities = {
  local: false,
  reachable: false,
  bridge: false,
  uploads: false,
  maxUploadBytes: null,
  projectFiles: false,
  visionLookup: false,
};

export async function getHostCapabilities(agentId: string): Promise<HostCapabilities> {
  if (!isTauriRuntime()) return NO_CAPABILITIES;
  return invoke<HostCapabilities>('attachments_capabilities', { agentId });
}

/** Whether the model accepts pictures; null when the host cannot tell. */
export async function getModelVision(agentId: string, provider: string, model: string): Promise<boolean | null> {
  if (!isTauriRuntime() || !provider || !model) return null;
  return invoke<boolean | null>('attachments_model_vision', { agentId, provider, model });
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
  return invoke<ProjectFilesOutcome>('search_project_files', { agentId, root, query, limit, showHidden });
}

export interface SendTurnRequest {
  /** The body of the run request without its `input`. */
  body: Record<string, unknown>;
  text: string;
  items: SendItem[];
  /** The session's project folder; `@file:` mentions are resolved in it. */
  cwd: string | null;
  idempotencyKey: string | null;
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
  return invoke<SendTurnResult>('send_turn', { agentId, request });
}

export interface StoredImage {
  path: string;
  hash: string | null;
  thumbnail: string | null;
}

/** Thumbnails for the pictures stored messages name by path. */
export async function getSentImageThumbnails(agentId: string, paths: string[]): Promise<StoredImage[]> {
  if (!isTauriRuntime() || paths.length === 0) return [];
  return invoke<StoredImage[]>('sent_image_thumbnails', { agentId, paths });
}

/** The larger view of a sent picture, as a `data:` URL, or null when Iris has no copy. */
export async function getSentImagePreview(hash: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>('sent_image_preview', { hash });
}
