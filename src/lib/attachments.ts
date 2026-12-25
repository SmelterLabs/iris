/**
 * Attachments of the chat composer: what a chip is, the rules for adding one, how chips change
 * while a file uploads, `@` mentions, and how a sent message is read back for display.
 *
 * The webview never holds file content. A chip carries an id, a name, a size and (for pictures)
 * a small thumbnail; Rust reads, uploads and sends the file itself (see `attachmentsIpc.ts`).
 *
 * Plain TypeScript with no Svelte or DOM dependency.
 */
import { trimEndSlashes } from './sessions';
import type { ChatAttachment, HostCapabilities, StagedAttachment } from './types';

/** Most chips one message can carry. */
export const MAX_ATTACHMENTS = 20;
/** Most pictures the gateway accepts in one message. */
export const MAX_IMAGES = 10;
/** Pasted text longer than this becomes a text attachment instead of filling the input. */
export const LONG_PASTE_CHARS = 3000;
/** Largest pasted text that can be attached. */
export const MAX_PASTE_BYTES = 8 * 1024 * 1024;
/** Most web pages one message carries. */
export const MAX_PAGES = 5;
/** How many recently attached files are remembered. */
export const MAX_RECENT_FILES = 12;

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

function baseName(path: string): string {
  const trimmed = trimEndSlashes(path, '/\\');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || trimmed;
}

// --- Chips -----------------------------------------------------------------------------------

/** The chip of a file Rust has staged. */
export function chipFromStaged(staged: StagedAttachment): ChatAttachment {
  return {
    id: staged.id,
    kind: staged.kind,
    name: staged.name,
    mimeType: staged.mimeType,
    size: staged.size,
    source: staged.source,
    thumbnail: staged.thumbnail ?? null,
    localPath: staged.owned ? null : staged.path,
    hostPath: null,
    isDir: false,
    status: 'ready',
    progress: null,
    error: null,
    uploadedFor: staged.uploaded?.agentId ?? null,
  };
}

/** The chip of a file or folder referred to by its path on the agent's host. */
export function chipFromHostPath(hostPath: string, isDir: boolean, source: string, size: number | null = null): ChatAttachment {
  return {
    id: `path:${hostPath}`,
    kind: 'path',
    name: baseName(hostPath),
    mimeType: isDir ? 'inode/directory' : '',
    size,
    source,
    thumbnail: null,
    localPath: null,
    hostPath,
    isDir,
    status: 'ready',
    progress: null,
    error: null,
    uploadedFor: null,
  };
}

/** A web address as people read it on a chip: without the scheme and a trailing slash. */
export function pageLabel(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '') || url;
}

/**
 * Check a web address typed by the user. `https://` is assumed when no scheme is given. Only
 * `http` and `https` pages can be attached, and never an address with sign-in details in it.
 */
export function checkPageUrl(input: string): { url: string } | { error: string } {
  const typed = input.trim();
  if (!typed) return { error: 'Enter the address of a web page.' };
  if (/\s/.test(typed)) return { error: 'A web address cannot contain spaces.' };
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[^/:]+:\d/.test(typed) ? typed : `https://${typed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { error: 'That web address is not valid.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'Only http and https pages can be attached.' };
  }
  if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
    return { error: 'That web address is not valid.' };
  }
  if (parsed.username || parsed.password) {
    return { error: 'An address with a user name or password in it cannot be attached.' };
  }
  if (parsed.href.length > 2000) return { error: 'That web address is too long.' };
  return { url: parsed.href };
}

/** The chip of a web page, named by its address. */
export function chipFromUrl(url: string): ChatAttachment {
  return {
    id: `url:${url}`,
    kind: 'url',
    name: pageLabel(url),
    mimeType: 'text/uri-list',
    size: null,
    source: 'url',
    thumbnail: null,
    localPath: null,
    hostPath: url,
    isDir: false,
    status: 'ready',
    progress: null,
    error: null,
    uploadedFor: null,
  };
}

/** A chip that names something where it is (a host path, a web page) and has no staged file. */
export function isReferenceChip(chip: Pick<ChatAttachment, 'kind'>): boolean {
  return chip.kind === 'path' || chip.kind === 'url';
}

/** A plain file must be copied to a host on another computer before it can be sent. */
export function needsUpload(chip: ChatAttachment, agentId: string, caps: Pick<HostCapabilities, 'local'>): boolean {
  return chip.kind === 'file' && !caps.local && chip.uploadedFor !== agentId;
}

/** Why a plain file can never be copied to the agent's host, or null when it can be. */
export function uploadBlockReason(
  chip: Pick<ChatAttachment, 'kind' | 'name' | 'size'>,
  caps: Pick<HostCapabilities, 'local' | 'uploads' | 'maxUploadBytes'>,
): string | null {
  if (chip.kind !== 'file' || caps.local) return null;
  if (!caps.uploads) {
    return `"${chip.name}" cannot be sent to this host: it only accepts pictures and small text files until the Iris bridge plugin is installed on its gateway.`;
  }
  if (typeof caps.maxUploadBytes === 'number' && typeof chip.size === 'number' && chip.size > caps.maxUploadBytes) {
    return `"${chip.name}" is too large (${formatBytes(chip.size)}). This host accepts files up to ${formatBytes(caps.maxUploadBytes)}.`;
  }
  return null;
}

export interface Rejection {
  name: string;
  message: string;
}

export interface AdditionResult {
  /** The chips after the addition. */
  chips: ChatAttachment[];
  /** The chips that were added, in order. */
  added: ChatAttachment[];
  rejected: Rejection[];
}

function sameThing(a: ChatAttachment, b: ChatAttachment): boolean {
  if (a.id === b.id) return true;
  if (isReferenceChip(a) || isReferenceChip(b)) return a.kind === b.kind && a.hostPath === b.hostPath;
  return Boolean(a.localPath) && a.localPath === b.localPath;
}

/**
 * Add chips to the ones already there, applying every rule that can be checked before sending:
 * no duplicates, at most `MAX_ATTACHMENTS` chips, `MAX_IMAGES` pictures and `MAX_PAGES` web
 * pages, and nothing the agent's host cannot receive.
 */
export function addChips(
  existing: readonly ChatAttachment[],
  incoming: readonly ChatAttachment[],
  caps: Pick<HostCapabilities, 'local' | 'uploads' | 'maxUploadBytes'> | null,
): AdditionResult {
  const chips = [...existing];
  const added: ChatAttachment[] = [];
  const rejected: Rejection[] = [];
  let images = chips.filter((c) => c.kind === 'image').length;
  let pages = chips.filter((c) => c.kind === 'url').length;
  let overCount = 0;
  let overImages = 0;

  for (const chip of incoming) {
    if (chips.some((c) => sameThing(c, chip))) {
      rejected.push({ name: chip.name, message: `"${chip.name}" is already attached.` });
      continue;
    }
    if (chips.length >= MAX_ATTACHMENTS) {
      overCount += 1;
      rejected.push({ name: chip.name, message: '' });
      continue;
    }
    if (chip.kind === 'image' && images >= MAX_IMAGES) {
      overImages += 1;
      rejected.push({ name: chip.name, message: '' });
      continue;
    }
    if (chip.kind === 'url' && pages >= MAX_PAGES) {
      rejected.push({ name: chip.name, message: `A message can carry at most ${MAX_PAGES} web pages.` });
      continue;
    }
    const blocked = caps ? uploadBlockReason(chip, caps) : null;
    if (blocked) {
      rejected.push({ name: chip.name, message: blocked });
      continue;
    }
    if (chip.kind === 'image') images += 1;
    if (chip.kind === 'url') pages += 1;
    chips.push(chip);
    added.push(chip);
  }

  const withMessage = rejected.filter((r) => r.message);
  if (overImages > 0) {
    withMessage.push({
      name: '',
      message: `A message can carry at most ${MAX_IMAGES} pictures. ${overImages === 1 ? '1 picture was' : `${overImages} pictures were`} not added.`,
    });
  }
  if (overCount > 0) {
    withMessage.push({
      name: '',
      message: `A message can carry at most ${MAX_ATTACHMENTS} attachments. ${overCount === 1 ? '1 item was' : `${overCount} items were`} not added.`,
    });
  }
  return { chips, added, rejected: withMessage };
}

/** One line for the composer from the things that could not be attached. */
export function rejectionSummary(rejected: readonly Rejection[]): string | null {
  if (rejected.length === 0) return null;
  if (rejected.length <= 2) return rejected.map((r) => r.message).join(' ');
  return `${rejected[0].message} ${rejected.length - 1} more could not be attached.`;
}

function patchChip(
  chips: readonly ChatAttachment[],
  id: string,
  patch: (chip: ChatAttachment) => ChatAttachment,
): ChatAttachment[] {
  let changed = false;
  const next = chips.map((chip) => {
    if (chip.id !== id) return chip;
    changed = true;
    return patch(chip);
  });
  return changed ? next : (chips as ChatAttachment[]);
}

export function removeChip(chips: readonly ChatAttachment[], id: string): ChatAttachment[] {
  return chips.filter((chip) => chip.id !== id);
}

export function markUploading(chips: readonly ChatAttachment[], id: string): ChatAttachment[] {
  return patchChip(chips, id, (chip) => ({ ...chip, status: 'uploading', progress: 0, error: null }));
}

/** Progress of an upload, as bytes sent. Ignored for a chip that is not uploading. */
export function applyUploadProgress(chips: readonly ChatAttachment[], id: string, sent: number, total: number): ChatAttachment[] {
  return patchChip(chips, id, (chip) => {
    if (chip.status !== 'uploading') return chip;
    const progress = total > 0 ? Math.max(0, Math.min(1, sent / total)) : null;
    return progress === chip.progress ? chip : { ...chip, progress };
  });
}

export function markUploaded(chips: readonly ChatAttachment[], id: string, agentId: string): ChatAttachment[] {
  return patchChip(chips, id, (chip) => ({ ...chip, status: 'ready', progress: null, error: null, uploadedFor: agentId }));
}

export function markFailed(chips: readonly ChatAttachment[], id: string, message: string): ChatAttachment[] {
  return patchChip(chips, id, (chip) => ({ ...chip, status: 'error', progress: null, error: message }));
}

/** Why the message cannot be sent yet because of its chips, or null. */
export function sendBlocker(chips: readonly ChatAttachment[]): string | null {
  const failed = chips.filter((c) => c.status === 'error');
  if (failed.length > 0) {
    return failed.length === 1
      ? `"${failed[0].name}" could not be attached. Remove it or try it again before sending.`
      : `${failed.length} attachments could not be attached. Remove them or try them again before sending.`;
  }
  const busy = chips.filter((c) => c.status === 'uploading');
  if (busy.length > 0) {
    return busy.length === 1 ? `"${busy[0].name}" is still uploading.` : `${busy.length} files are still uploading.`;
  }
  return null;
}

/**
 * The note shown above the input when pictures are attached and the model is known not to
 * accept them. `supportsVision` is null when the host cannot tell; then nothing is shown.
 */
export function visionWarning(chips: readonly ChatAttachment[], supportsVision: boolean | null | undefined): string | null {
  if (supportsVision !== false) return null;
  const images = chips.filter((c) => c.kind === 'image').length;
  if (images === 0) return null;
  return `This model does not accept pictures. Hermes will describe ${images === 1 ? 'the picture' : 'the pictures'} to it in text instead.`;
}

/** The chips in the shape `send_turn` reads. */
export type SendItem =
  | { type: 'staged'; id: string }
  | { type: 'path'; name: string; path: string; isDir: boolean }
  | { type: 'url'; url: string };

export function sendItems(chips: readonly ChatAttachment[]): SendItem[] {
  return chips.map((chip) => {
    if (chip.kind === 'url') return { type: 'url', url: chip.hostPath ?? '' };
    if (chip.kind === 'path') return { type: 'path', name: chip.name, path: chip.hostPath ?? '', isDir: chip.isDir };
    return { type: 'staged', id: chip.id };
  });
}

/** Which drawing a chip without a thumbnail gets. */
export type FileIcon = 'image' | 'text' | 'code' | 'folder' | 'archive' | 'file' | 'link';

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|sh|ps1|sql|svelte|vue|html?|css|scss|json|ya?ml|toml|xml)$/i;
const ARCHIVE_EXT = /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;

export function fileIcon(chip: Pick<ChatAttachment, 'kind' | 'name' | 'isDir' | 'mimeType'>): FileIcon {
  if (chip.kind === 'url') return 'link';
  if (chip.kind === 'image' || chip.mimeType.startsWith('image/')) return 'image';
  if (chip.kind === 'path' && chip.isDir) return 'folder';
  if (CODE_EXT.test(chip.name)) return 'code';
  if (ARCHIVE_EXT.test(chip.name)) return 'archive';
  if (chip.kind === 'text' || chip.mimeType.startsWith('text/')) return 'text';
  return 'file';
}

// --- The attach menu -------------------------------------------------------------------------

export type AttachActionId = 'files' | 'images' | 'project' | 'clipboard' | 'screenshot' | 'mention' | 'url';

export interface AttachMenuEntry {
  id: AttachActionId;
  label: string;
  icon: 'upload' | 'image' | 'folder' | 'clipboard' | 'screenshot' | 'at' | 'link';
  /** Keys that do the same without the menu, e.g. `Ctrl+V`. */
  hint: string | null;
  disabled: boolean;
  /** Why the entry is disabled, shown as its tooltip. */
  reason: string | null;
}

export interface AttachMenuContext {
  /** What the agent's host can do; null while that is not known yet. */
  caps: Pick<HostCapabilities, 'local' | 'projectFiles'> | null;
  /** The session's project folder on the agent's host. */
  projectFolder: string | null;
  hints?: Partial<Record<AttachActionId, string>>;
  /**
   * Iris is open in a browser, served by another computer. Files and photos come from the
   * browser's device; the clipboard and the screen Iris could read are the server's, so
   * those two entries are left out (pasting into the message box still attaches).
   */
  inBrowser?: boolean;
}

/**
 * The entries of the attach menu, in order. An entry the agent's host cannot serve is left out
 * (searching a project on another computer needs the bridge plugin there); an entry that only
 * lacks a project folder is shown disabled, with the reason.
 */
export function buildAttachMenu(ctx: AttachMenuContext): AttachMenuEntry[] {
  const hint = (id: AttachActionId) => ctx.hints?.[id] ?? null;
  const entry = (id: AttachActionId, label: string, icon: AttachMenuEntry['icon']): AttachMenuEntry => ({
    id,
    label,
    icon,
    hint: hint(id),
    disabled: false,
    reason: null,
  });
  const entries: AttachMenuEntry[] = [
    entry('files', 'Upload files', 'upload'),
    entry('images', 'Upload photos or images', 'image'),
  ];
  const canSearchProject = ctx.caps ? ctx.caps.projectFiles : false;
  const noFolder = !ctx.projectFolder?.trim();
  const needsFolder = (e: AttachMenuEntry): AttachMenuEntry =>
    noFolder ? { ...e, disabled: true, reason: 'This session has no project folder.' } : e;
  if (canSearchProject) entries.push(needsFolder(entry('project', 'Add folder or files from the project', 'folder')));
  if (!ctx.inBrowser) {
    entries.push(entry('clipboard', 'Paste from clipboard', 'clipboard'));
    entries.push(entry('screenshot', 'Take a screenshot', 'screenshot'));
  }
  if (canSearchProject) entries.push(needsFolder(entry('mention', 'Reference an item with @', 'at')));
  entries.push(entry('url', 'Attach a web page', 'link'));
  return entries;
}

// --- Names Iris gives to things it makes -----------------------------------------------------

function stamp(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}.${two(now.getMinutes())}.${two(now.getSeconds())}`;
}

export function screenshotName(now: Date = new Date()): string {
  return `Screenshot ${stamp(now)}.png`;
}

export function clipboardImageName(now: Date = new Date()): string {
  return `Pasted image ${stamp(now)}.png`;
}

export function pastedTextName(now: Date = new Date()): string {
  return `Pasted text ${stamp(now)}.txt`;
}

/** Whether pasted text is long enough to become an attachment. */
export function isLongPaste(text: string): boolean {
  return text.length > LONG_PASTE_CHARS;
}

// --- Draft persistence -----------------------------------------------------------------------

const KINDS = new Set(['image', 'text', 'file', 'path', 'url']);

/**
 * Read stored chips defensively. A chip that was uploading or had failed comes back ready: the
 * caller checks it against what is still staged and starts its upload again if needed.
 */
export function parseStoredChips(raw: unknown): ChatAttachment[] {
  if (!Array.isArray(raw)) return [];
  const chips: ChatAttachment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const id = typeof rec?.id === 'string' ? rec.id : '';
    const kind = typeof rec?.kind === 'string' ? rec.kind : '';
    const name = typeof rec?.name === 'string' ? rec.name : '';
    if (!rec || !id || !name || !KINDS.has(kind) || seen.has(id)) continue;
    const hostPath = typeof rec.hostPath === 'string' && rec.hostPath ? rec.hostPath : null;
    if ((kind === 'path' || kind === 'url') && !hostPath) continue;
    seen.add(id);
    chips.push({
      id,
      kind: kind as ChatAttachment['kind'],
      name,
      mimeType: typeof rec.mimeType === 'string' ? rec.mimeType : '',
      size: typeof rec.size === 'number' && Number.isFinite(rec.size) ? rec.size : null,
      source: typeof rec.source === 'string' ? rec.source : 'upload',
      thumbnail: typeof rec.thumbnail === 'string' && rec.thumbnail.startsWith('data:image/') ? rec.thumbnail : null,
      localPath: typeof rec.localPath === 'string' && rec.localPath ? rec.localPath : null,
      hostPath,
      isDir: rec.isDir === true,
      status: 'ready',
      progress: null,
      error: null,
      uploadedFor: typeof rec.uploadedFor === 'string' && rec.uploadedFor ? rec.uploadedFor : null,
    });
    if (chips.length >= MAX_ATTACHMENTS) break;
  }
  return chips;
}

/** The chips worth writing to disk with a draft: everything but transient state. */
export function chipsToStore(chips: readonly ChatAttachment[]): ChatAttachment[] {
  return chips.map((chip) => ({ ...chip, status: 'ready', progress: null, error: null }));
}

/**
 * After a restart: keep path references, and staged chips whose file Rust still has. Returns the
 * kept chips and how many were dropped.
 */
export function reconcileStoredChips(
  chips: readonly ChatAttachment[],
  stillStaged: readonly StagedAttachment[],
): { chips: ChatAttachment[]; dropped: number } {
  const staged = new Map(stillStaged.map((s) => [s.id, s]));
  const kept: ChatAttachment[] = [];
  for (const chip of chips) {
    if (isReferenceChip(chip)) {
      kept.push(chip);
      continue;
    }
    const current = staged.get(chip.id);
    if (current) kept.push({ ...chip, uploadedFor: current.uploaded?.agentId ?? null });
  }
  return { chips: kept, dropped: chips.length - kept.length };
}

/** Ids of every staged file the given drafts still refer to. */
export function stagedIdsInUse(byKey: Record<string, readonly ChatAttachment[]>): string[] {
  const ids = new Set<string>();
  for (const chips of Object.values(byKey)) {
    for (const chip of chips) if (!isReferenceChip(chip)) ids.add(chip.id);
  }
  return [...ids];
}

// --- Recently attached files -----------------------------------------------------------------

export interface RecentFile {
  path: string;
  name: string;
  /** Unix milliseconds of the last time it was attached. */
  at: number;
}

export function parseRecentFiles(raw: unknown): RecentFile[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentFile[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const path = typeof rec?.path === 'string' ? rec.path : '';
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({
      path,
      name: typeof rec?.name === 'string' && rec.name ? rec.name : baseName(path),
      at: typeof rec?.at === 'number' ? rec.at : 0,
    });
    if (out.length >= MAX_RECENT_FILES) break;
  }
  return out;
}

/** Put the user's own files among `chips` at the front of the recent list. */
export function rememberRecentFiles(recents: readonly RecentFile[], chips: readonly ChatAttachment[], nowMs: number): RecentFile[] {
  const fresh: RecentFile[] = [];
  for (const chip of chips) {
    if (isReferenceChip(chip) || !chip.localPath) continue;
    if (fresh.some((f) => f.path === chip.localPath)) continue;
    fresh.push({ path: chip.localPath, name: chip.name, at: nowMs });
  }
  if (fresh.length === 0) return recents as RecentFile[];
  const paths = new Set(fresh.map((f) => f.path));
  return [...fresh, ...recents.filter((r) => !paths.has(r.path))].slice(0, MAX_RECENT_FILES);
}

// --- @ mentions ------------------------------------------------------------------------------

const NEEDS_QUOTES = /[\s()[\]{}<>"'`]/;

/**
 * A mention in the form Hermes uses: `@file:src/app.ts`, `@folder:docs`. A path with spaces or
 * brackets is quoted, with backticks when possible, else double quotes, else single quotes.
 */
export function formatMention(kind: 'file' | 'folder', path: string): string {
  if (!NEEDS_QUOTES.test(path)) return `@${kind}:${path}`;
  const quote = !path.includes('`') ? '`' : !path.includes('"') ? '"' : "'";
  return `@${kind}:${quote}${path}${quote}`;
}

export interface MentionQuery {
  /** Index of the `@`. */
  start: number;
  /** What was typed after the `@` (and after `file:` or `folder:`, if typed). */
  query: string;
}

/**
 * The mention being typed at the caret, or null. A mention starts with `@` at the start of the
 * text or after whitespace or an opening bracket, and runs to the caret without whitespace.
 */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('@');
  if (start < 0) return null;
  if (start > 0 && !/[\s([{]/.test(before[start - 1])) return null;
  const typed = before.slice(start + 1);
  if (/\s/.test(typed) || /["'`]/.test(typed)) return null;
  // A finished reference of another kind (`@diff`, `@url:...`) is not a file/model search.
  if (/^(?:url|git):/i.test(typed)) return null;
  return { start, query: typed.replace(/^(?:file|folder|model):/i, '') };
}

/** Replace the mention being typed with the chosen one, followed by a space. */
export function insertMention(text: string, query: MentionQuery, caret: number, mention: string): { text: string; caret: number } {
  const head = text.slice(0, query.start);
  const tail = text.slice(caret).replace(/^[^\s]*/, '');
  const spacer = tail.startsWith(' ') ? '' : ' ';
  const next = `${head}${mention}${spacer}${tail}`;
  return { text: next, caret: head.length + mention.length + 1 };
}

// --- Reading a sent message ------------------------------------------------------------------

export const FILES_BLOCK_HEADER =
  '[Attached files: these paths are on your host. Open them with your file tools when you need their content.]';
export const FILES_BLOCK_FOOTER = '[End of attached files]';
export const PAGES_BLOCK_HEADER =
  '[Attached web pages: read them with your web tools if their content is not included with this message.]';
export const PAGES_BLOCK_FOOTER = '[End of attached web pages]';
const DEFAULT_IMAGE_PROMPTS = new Set(['What do you see in this image?', 'What do you see in these images?']);

/** A file shown under a sent message. */
export interface SentFile {
  /** `text`: content travelled in the message. `file`/`folder`: named by path. `url`: a web page. */
  kind: 'text' | 'file' | 'folder' | 'url';
  name: string;
  /** Path on the agent's host, or the address of a web page; null for text sent inline. */
  path: string | null;
  /** Type and size as sent, e.g. `application/pdf, 1.2 MB`. */
  detail: string | null;
  /** Content of a text file sent inline. */
  content: string | null;
}

export interface SentMessage {
  /** What the user typed. */
  text: string;
  files: SentFile[];
  /** Paths or URLs the gateway recorded for the message's pictures, in order. */
  imagePaths: string[];
  /**
   * The message without anything the gateway added, for telling whether a stored message is the
   * one that was just sent.
   */
  matchText: string;
}

const IMAGE_NOTE_HEAD = /^\[The user (?:sent|attached) an image/;
const IMAGE_URL = 'image_url: ';
const IMAGE_HINT = /^\[Image attached(?: at)?: ([^\n]+)\]$/;
/** One line per picture that newer gateways store after the paths, in place of the picture itself. */
const IMAGE_PLACEHOLDER = /^\[screenshot(?: detail=[\w-]+)?\]$/;
const SECTION_START = /(?:^|\n\n)--- Attached file: ([^\n]+) ---\n/g;
const SECTION_END = /\n--- End of ([^\n]+) ---(?=\n\n|$)/g;
const BLOCK_LINE = /^- (file|folder) "((?:[^"\\]|\\.)*)"(?: \(([^)]*)\))?: (.+)$/;
const PAGE_LINE = /^- @url:(https?:\/\/\S+)$/;
/**
 * What a Hermes gateway adds to a stored message whose text holds `@` references: its warnings
 * and the content it fetched for the model.
 */
const GATEWAY_CONTEXT = /\n\n--- (?:Context Warnings|Attached Context) ---\n/;
const HAS_REFERENCE = /(?:^|[^\w/])@(?:(?:diff|staged)\b|(?:file|folder|git|url):\S)/;

/** Take the context a gateway attached for the model off a stored message. */
function splitGatewayContext(raw: string): string {
  const found = GATEWAY_CONTEXT.exec(raw);
  if (!found) return raw;
  const head = raw.slice(0, found.index);
  // Only a message that holds a reference gets such a tail; anything else is the user's own text.
  return HAS_REFERENCE.test(head) ? head : raw;
}

// The functions below read a message line by line. One pattern for a whole block of lines can take
// time that explodes with the length of a message made for it, and messages come from the gateway.

/** The picture note at the start of a message, and what follows it. */
function takeImageNote(text: string): { path: string; rest: string } | null {
  const head = IMAGE_NOTE_HEAD.exec(text);
  if (!head) return null;
  for (let at = head[0].length; ; ) {
    const newline = text.indexOf('\n', at);
    const end = newline < 0 ? text.length : newline;
    if (text[end - 1] === ']' && (newline < 0 || text[newline + 1] === '\n')) {
      const line = text.slice(at, end);
      const url = line.indexOf(IMAGE_URL);
      const path = url < 0 ? '' : line.slice(url + IMAGE_URL.length, -1).replace(/(?<=.) ~$/, '');
      if (path) return { path: path.trim(), rest: newline < 0 ? '' : text.slice(newline + 2) };
    }
    if (newline < 0) return null;
    at = newline + 1;
  }
}

/** The block of picture paths at the end of a message, and what comes before it. */
function takeImageHints(text: string): { paths: string[]; rest: string } | null {
  const start = text.lastIndexOf('\n\n');
  if (start < 0) return null;
  const paths: string[] = [];
  for (const line of text.slice(start + 2).replace(/\n$/, '').split('\n')) {
    const hint = IMAGE_HINT.exec(line);
    if (!hint) return null;
    paths.push(hint[1].trim());
  }
  return { paths, rest: text.slice(0, start) };
}

/** Take the text files sent inside a message out of it. */
function takeTextSections(text: string): { text: string; files: SentFile[] } {
  // Where each name's sections end, last one first.
  const ends = new Map<string, { index: number; after: number }[]>();
  for (const end of text.matchAll(SECTION_END)) {
    const known = ends.get(end[1]);
    const entry = { index: end.index, after: end.index + end[0].length };
    if (known) known.push(entry);
    else ends.set(end[1], [entry]);
  }
  if (ends.size === 0) return { text, files: [] };
  for (const known of ends.values()) known.reverse();

  const files: SentFile[] = [];
  let kept = '';
  let from = 0;
  SECTION_START.lastIndex = 0;
  for (let start = SECTION_START.exec(text); start; start = SECTION_START.exec(text)) {
    const contentStart = SECTION_START.lastIndex;
    const known = ends.get(start[1]) ?? [];
    while (known.length > 0 && known[known.length - 1].index < contentStart) known.pop();
    const end = known.pop();
    if (!end) {
      SECTION_START.lastIndex = start.index + 1;
      continue;
    }
    files.push({ kind: 'text', name: start[1], path: null, detail: null, content: text.slice(contentStart, end.index) });
    kept += text.slice(from, start.index);
    from = end.after;
    SECTION_START.lastIndex = from;
  }
  return { text: kept + text.slice(from), files };
}

/** A message without the placeholder lines at its end. */
function cutImagePlaceholders(text: string): string {
  let body = text;
  for (;;) {
    const trimmed = body.trimEnd();
    const lineStart = trimmed.lastIndexOf('\n');
    if (lineStart < 0 || !IMAGE_PLACEHOLDER.test(trimmed.slice(lineStart + 1))) return body;
    body = trimmed.slice(0, lineStart).trimEnd();
  }
}

/** Take the picture notes the gateway adds to a stored message off it. */
export function splitImageNotes(raw: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  let rest = raw;
  for (let note = takeImageNote(rest); note; note = takeImageNote(rest)) {
    paths.push(note.path);
    rest = note.rest;
  }
  if (paths.length === 0) {
    // The placeholder lines only count together with the paths: on their own they are text.
    const hints = takeImageHints(cutImagePlaceholders(rest));
    if (hints) {
      paths.push(...hints.paths);
      rest = hints.rest;
    }
  }
  return paths.length > 0 ? { text: rest, paths } : { text: raw, paths: [] };
}

function parseFilesBlock(body: string): SentFile[] | null {
  const files: SentFile[] = [];
  for (const line of body.split('\n')) {
    const entry = BLOCK_LINE.exec(line);
    if (!entry) return null;
    files.push({
      kind: entry[1] as 'file' | 'folder',
      name: entry[2].replace(/\\(.)/g, '$1'),
      path: entry[4].trim(),
      detail: entry[3]?.trim() || null,
      content: null,
    });
  }
  return files;
}

/**
 * Read a user message as Iris sent it (and as the gateway stored it) into what the transcript
 * shows: the typed text, the files, and the pictures. Text that does not follow the format is
 * returned as it is, so a message from another client is never mangled.
 */
export function parseSentMessage(raw: string): SentMessage {
  // The gateway writes its picture lines and its attached context after the text, in either order.
  let noted = splitImageNotes(raw);
  const withoutContext = splitGatewayContext(noted.text);
  if (withoutContext !== noted.text) {
    const again = noted.paths.length === 0 ? splitImageNotes(withoutContext) : null;
    noted = again && again.paths.length > 0 ? again : { text: withoutContext, paths: noted.paths };
  }
  let text = noted.text;
  const files: SentFile[] = [];
  const pages: SentFile[] = [];

  const pagesEnd = text.endsWith(PAGES_BLOCK_FOOTER) ? text.length - PAGES_BLOCK_FOOTER.length : -1;
  const pagesStart = pagesEnd >= 0 ? text.lastIndexOf(PAGES_BLOCK_HEADER, pagesEnd) : -1;
  if (pagesStart >= 0 && (pagesStart === 0 || text.slice(0, pagesStart).endsWith('\n\n'))) {
    const lines = text.slice(pagesStart + PAGES_BLOCK_HEADER.length, pagesEnd).trim().split('\n');
    const urls = lines.map((line) => PAGE_LINE.exec(line)?.[1] ?? null);
    if (urls.length > 0 && urls.every((url) => url !== null)) {
      for (const url of urls as string[]) pages.push({ kind: 'url', name: pageLabel(url), path: url, detail: null, content: null });
      text = text.slice(0, pagesStart).replace(/\n\n$/, '');
    }
  }

  const end = text.endsWith(FILES_BLOCK_FOOTER) ? text.length - FILES_BLOCK_FOOTER.length : -1;
  const start = end >= 0 ? text.lastIndexOf(FILES_BLOCK_HEADER, end) : -1;
  if (start >= 0 && (start === 0 || text.slice(0, start).endsWith('\n\n'))) {
    const body = text.slice(start + FILES_BLOCK_HEADER.length, end).trim();
    const parsed = parseFilesBlock(body);
    if (parsed) {
      files.push(...parsed);
      text = text.slice(0, start).replace(/\n\n$/, '');
    }
  }

  const inline = takeTextSections(text);
  text = inline.text;
  files.unshift(...inline.files);
  files.push(...pages);

  text = text.trim();
  const matchText = noted.text.trim();
  const hasExtras = noted.paths.length > 0 || files.length > 0;
  if (DEFAULT_IMAGE_PROMPTS.has(text) && noted.paths.length > 0 && files.length === 0) text = '';
  return {
    text,
    files,
    imagePaths: noted.paths,
    matchText: hasExtras && DEFAULT_IMAGE_PROMPTS.has(matchText) ? '' : matchText,
  };
}

export const PICTURES_BLOCK_HEADER =
  '[Attached pictures: these image files are on your host. Look at each one with your vision tool (vision_analyze) before you continue.]';
export const PICTURES_BLOCK_FOOTER = '[End of attached pictures]';
const PICTURE_LINE = /^- picture "((?:[^"\\]|\\.)*)" \(([^)]*)\): (.+)$/;

/** A steer as Iris sent it and the gateway stored it: what was typed, its files and pictures. */
export interface SentSteer {
  text: string;
  files: SentFile[];
  pictures: SentPicture[];
}

/**
 * Read a stored steer. A steer reaches the agent as text, so its pictures are named by their
 * path on the host in a block at the end; the rest is read like a sent message. Text that does
 * not follow the format is returned as it is.
 */
export function parseSentSteer(raw: string): SentSteer {
  let rest = raw.trimEnd();
  const pictures: SentPicture[] = [];
  const end = rest.endsWith(PICTURES_BLOCK_FOOTER) ? rest.length - PICTURES_BLOCK_FOOTER.length : -1;
  const start = end >= 0 ? rest.lastIndexOf(PICTURES_BLOCK_HEADER, end) : -1;
  if (start >= 0 && (start === 0 || rest.slice(0, start).endsWith('\n\n'))) {
    const lines = rest.slice(start + PICTURES_BLOCK_HEADER.length, end).trim().split('\n');
    const parsed = lines.map((line) => PICTURE_LINE.exec(line));
    if (parsed.length > 0 && parsed.every((entry) => entry !== null)) {
      for (const entry of parsed as RegExpExecArray[]) {
        const path = entry[3].trim();
        const hash = storedImageHash(path);
        pictures.push({ key: hash ?? path, name: entry[1].replace(/\\(.)/g, '$1'), hash, path, thumbnail: null });
      }
      rest = rest.slice(0, start).replace(/\n\n$/, '');
    }
  }
  const sent = parseSentMessage(rest);
  const text = pictures.length > 0 && sent.files.length === 0 && DEFAULT_IMAGE_PROMPTS.has(sent.text) ? '' : sent.text;
  return { text, files: sent.files, pictures };
}

/** The same key for a message as sent and as stored, for matching the two. */
export function sentMatchKey(raw: string): string {
  const { matchText } = parseSentMessage(raw);
  return DEFAULT_IMAGE_PROMPTS.has(matchText) ? '' : matchText;
}

/**
 * The content hash a stored picture's path carries. The HTTP API names the file by its content
 * (`api_<32 hex>.png`); an upload over the session connection keeps its own name in a folder
 * named by its content (`<64 hex>/<name>.png`), whose first half is the same hash.
 */
export function storedImageHash(path: string): string | null {
  const match = /^api_([0-9a-f]{32})\.(?:png|jpe?g|gif|webp)$/.exec(baseName(path));
  if (match) return match[1];
  const folder = /(?:^|[\\/])([0-9a-f]{64})[\\/][^\\/]+\.(?:png|jpe?g|gif|webp)$/.exec(path);
  return folder ? folder[1].slice(0, 32) : null;
}

/** A picture under a message: sent just now, or named by a stored message. */
export interface SentPicture {
  /** Stable key: the content hash when known, else the recorded path. */
  key: string;
  name: string | null;
  hash: string | null;
  /** Path or URL the gateway recorded; null until the message is stored. */
  path: string | null;
  /** `data:` or `http(s)` picture to show; null when it has to be looked up by hash or path. */
  thumbnail: string | null;
}

export function picturesFromPaths(paths: readonly string[]): SentPicture[] {
  return paths.map((path) => {
    const hash = storedImageHash(path);
    const remote = /^(?:https?:|data:image\/)/i.test(path);
    return { key: hash ?? path, name: null, hash, path, thumbnail: remote ? path : null };
  });
}

/** What a chip looks like under a message that is on its way. */
export function sentViewOfChips(chips: readonly ChatAttachment[]): { files: SentFile[]; pictures: SentPicture[] } {
  const files: SentFile[] = [];
  const pictures: SentPicture[] = [];
  for (const chip of chips) {
    if (chip.kind === 'image') {
      pictures.push({ key: chip.id, name: chip.name, hash: null, path: null, thumbnail: chip.thumbnail });
    } else if (chip.kind === 'url') {
      files.push({ kind: 'url', name: chip.name, path: chip.hostPath, detail: null, content: null });
    } else if (chip.kind === 'path') {
      files.push({ kind: chip.isDir ? 'folder' : 'file', name: chip.name, path: chip.hostPath, detail: null, content: null });
    } else {
      files.push({
        kind: chip.kind === 'text' ? 'text' : 'file',
        name: chip.name,
        path: null,
        detail: [chip.mimeType, formatBytes(chip.size)].filter(Boolean).join(', ') || null,
        content: null,
      });
    }
  }
  return { files, pictures };
}
