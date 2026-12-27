/**
 * The Files tab of the right rail: what its tree shows.
 *
 * This module holds the tree's rules and nothing that touches the screen or the backend: which
 * entries are hidden by default, how the loaded folders become the rows on screen, how a git
 * status answer becomes the dot of a row, and the words of the states with nothing to list.
 * Plain TypeScript with no Svelte or DOM dependency.
 *
 * A folder's children are asked for when the folder is expanded (`fileExplorerIpc.ts`) and
 * kept by the component as `FolderNodes`; nothing here reads ahead.
 */
import { trimEndSlashes } from './sessions';

// --- The backend's answers (`workspace_files.rs`) -------------------------------------------

export type DirListingStatus =
  | 'ok'
  | 'missing'
  | 'denied'
  | 'invalid'
  | 'no_bridge'
  | 'unreachable'
  | 'error';

export interface DirEntry {
  name: string;
  /** Full path on the host the folder is on. */
  path: string;
  kind: 'file' | 'folder';
  size: number | null;
  /** Hidden until hidden entries are asked for. */
  hidden: boolean;
}

export interface DirListing {
  status: DirListingStatus;
  /** The folder that was listed. */
  path: string;
  name: string;
  /** Folders first, each group by name. */
  entries: DirEntry[];
  /** True when the folder holds more entries than one listing carries. */
  truncated: boolean;
  local: boolean;
  reason: string | null;
}

export type GitFileState = 'modified' | 'added' | 'untracked' | 'deleted';

export interface GitFileStatus {
  /** Path below the folder that was asked about, with forward slashes. */
  path: string;
  status: GitFileState;
  /** True for an untracked folder, which stands for everything inside it. */
  dir: boolean;
}

export interface GitStatusOutcome {
  status: 'ok' | 'not_a_repo' | 'unavailable' | 'error';
  entries: GitFileStatus[];
  truncated: boolean;
}

/** A listing that only says why there is nothing to show. */
export function failedListing(
  status: Exclude<DirListingStatus, 'ok'>,
  path: string,
  reason: string,
): DirListing {
  return {
    status,
    path,
    name: baseName(path),
    entries: [],
    truncated: false,
    local: false,
    reason,
  };
}

// --- Paths ----------------------------------------------------------------------------------

/** The last segment of a path, whichever slash it uses. */
export function baseName(path: string): string {
  const trimmed = trimEndSlashes(path, '/\\');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return cut >= 0 ? trimmed.slice(cut + 1) || trimmed : trimmed || path;
}

function usesBackslashes(path: string): boolean {
  return path.includes('\\') && !path.startsWith('/');
}

/**
 * A path below a folder, with forward slashes: `src/app.ts`. Empty for the folder itself, null
 * for a path that is not inside it. Slashes of either kind match each other.
 */
export function relativePath(root: string, path: string): string | null {
  const from = trimEndSlashes(root.replace(/\\/g, '/'));
  const to = trimEndSlashes(path.replace(/\\/g, '/'));
  if (to === from) return '';
  // The top of a disk (`/`, `C:/`) is left with no slash to cut at.
  const prefix = `${from}/`;
  return to.startsWith(prefix) ? to.slice(prefix.length) : null;
}

export interface Breadcrumb {
  label: string;
  /** The folder this crumb stands for. */
  path: string;
}

/**
 * The folders a path leads through, from the top of the disk down: `/`, `workspace`,
 * `demo-app`; or `C:`, `workspace`, `demo-app` for a drive path.
 */
export function breadcrumbs(path: string): Breadcrumb[] {
  const separator = usesBackslashes(path) ? '\\' : '/';
  const text = trimEndSlashes(path, '/\\');
  const crumbs: Breadcrumb[] = [];
  const drive = /^[A-Za-z]:/.exec(text)?.[0];
  let rest = text;
  let current = '';
  if (drive) {
    current = `${drive}${separator}`;
    crumbs.push({ label: drive, path: current });
    rest = text.slice(drive.length);
  } else if (path.startsWith('/')) {
    current = '/';
    crumbs.push({ label: '/', path: '/' });
  }
  for (const part of rest.split(/[/\\]+/)) {
    if (!part) continue;
    current = current && !/[/\\]$/.test(current) ? `${current}${separator}${part}` : `${current}${part}`;
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}

/**
 * The folder the tree starts at for a session: its working folder, else the folder of the
 * project it belongs to. Null when there is neither.
 */
export function explorerRootFor(
  session: { cwd?: string | null } | null | undefined,
  projectRoot: string | null | undefined,
): string | null {
  if (!session) return null;
  return session.cwd?.trim() || projectRoot?.trim() || null;
}

// --- Hidden entries -------------------------------------------------------------------------

/**
 * Names hidden until hidden entries are asked for: version-control data, dependencies and
 * build output. The backend marks the same names.
 */
export const HIDDEN_NAMES: readonly string[] = ['.git', 'node_modules', 'target', '__pycache__'];

export function isHiddenName(name: string): boolean {
  return HIDDEN_NAMES.includes(name.toLowerCase());
}

/** The entries of a folder that are listed. */
export function visibleEntries(entries: readonly DirEntry[], showHidden: boolean): DirEntry[] {
  if (showHidden) return entries.slice();
  return entries.filter((entry) => !entry.hidden && !isHiddenName(entry.name));
}

// --- The tree -------------------------------------------------------------------------------

export interface ExplorerProblem {
  title: string;
  detail: string;
  /** Whether asking again can give another answer. */
  retry: boolean;
}

/** What is known about one folder that was asked for. */
export interface FolderNode {
  state: 'loading' | 'ok' | 'error';
  /** Kept from the answer before while the folder is being read again. */
  entries: DirEntry[];
  truncated: boolean;
  status: DirListingStatus;
  problem: ExplorerProblem | null;
}

/** Folders that were asked for, by the path they were asked with. */
export type FolderNodes = Record<string, FolderNode>;

export const LOADING_NODE: FolderNode = Object.freeze({
  state: 'loading',
  entries: [],
  truncated: false,
  status: 'ok',
  problem: null,
}) as FolderNode;

/** The node a listing answer becomes. */
export function nodeFromListing(listing: DirListing): FolderNode {
  if (listing.status === 'ok') {
    return {
      state: 'ok',
      entries: listing.entries,
      truncated: listing.truncated,
      status: 'ok',
      problem: null,
    };
  }
  return {
    state: 'error',
    entries: [],
    truncated: false,
    status: listing.status,
    problem: describeListingProblem(listing),
  };
}

export type TreeRow =
  | {
      type: 'entry';
      key: string;
      depth: number;
      entry: DirEntry;
      /** A folder whose children are shown. */
      expanded: boolean;
      /** A folder whose children are being read. */
      loading: boolean;
    }
  | {
      /** A line that is not an entry: a folder that is loading, empty, cut short or unreadable. */
      type: 'note';
      key: string;
      depth: number;
      tone: 'info' | 'error';
      text: string;
      /** The folder to read again, on a line that offers it. */
      retryPath: string | null;
    };

function note(
  folder: string,
  depth: number,
  text: string,
  tone: 'info' | 'error' = 'info',
  retryPath: string | null = null,
): TreeRow {
  return { type: 'note', key: `${folder}\nnote\n${text}`, depth, tone, text, retryPath };
}

/**
 * The rows of the tree, top to bottom: the entries of the root folder and, under each expanded
 * folder, the entries of that folder. A folder that is collapsed, or was never asked for,
 * contributes its own row only.
 */
export function flattenTree(
  root: string,
  nodes: FolderNodes,
  expanded: ReadonlySet<string>,
  showHidden: boolean,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (folder: string, depth: number) => {
    const node = nodes[folder];
    if (!node) return;
    const entries = visibleEntries(node.entries, showHidden);
    for (const entry of entries) {
      const isFolder = entry.kind === 'folder';
      const open = isFolder && expanded.has(entry.path);
      const child = open ? nodes[entry.path] : undefined;
      rows.push({
        type: 'entry',
        key: entry.path,
        depth,
        entry,
        expanded: open,
        loading: Boolean(open && (!child || child.state === 'loading')),
      });
      if (open) walk(entry.path, depth + 1);
    }
    if (depth === 0) return;
    // The lines under an expanded folder that has no rows of its own to explain itself.
    if (node.state === 'error') {
      rows.push(note(folder, depth, node.problem?.title ?? 'Could not list this folder', 'error', folder));
    } else if (entries.length === 0) {
      if (node.state === 'loading') rows.push(note(folder, depth, 'Loading…'));
      else rows.push(note(folder, depth, node.entries.length > 0 ? 'Hidden items only' : 'Empty folder'));
    }
    if (node.truncated) {
      rows.push(note(folder, depth, `Only the first ${node.entries.length} items are listed`));
    }
  };
  walk(root, 0);
  return rows;
}

/** The folders to read again on a refresh: the root and every expanded folder under it. */
export function foldersToRefresh(
  root: string,
  nodes: FolderNodes,
  expanded: ReadonlySet<string>,
): string[] {
  const paths = [root];
  for (const path of Object.keys(nodes)) {
    if (path !== root && expanded.has(path)) paths.push(path);
  }
  return paths;
}

// --- Git status -----------------------------------------------------------------------------

/** The states a row can show a dot for. A deleted file has no row; it marks its folders. */
export type GitDot = 'modified' | 'added' | 'untracked';

export interface GitIndex {
  /** The state of each changed file, by its path below the root. */
  files: Map<string, GitDot>;
  /** The state a folder shows for what is inside it. */
  folders: Map<string, GitDot>;
  /** Untracked folders, each ending in `/`: everything inside one is untracked. */
  untrackedFolders: string[];
}

export const EMPTY_GIT_INDEX: GitIndex = Object.freeze({
  files: new Map(),
  folders: new Map(),
  untrackedFolders: [],
}) as GitIndex;

const DOT_RANK: Record<GitDot, number> = { untracked: 1, added: 2, modified: 3 };

interface UntrackedLookup {
  /** Canonical untracked folder paths without trailing `/`, matched by parent-segment walk. */
  folders: ReadonlySet<string>;
  /** Non-canonical prefixes on a hand-built index (missing trailing `/`, `/`, or `""`). */
  other: readonly string[];
  source: readonly string[];
  length: number;
}

const EMPTY_PREFIXES: readonly string[] = Object.freeze([]);
const untrackedLookups = new WeakMap<GitIndex, UntrackedLookup>();

function untrackedLookupFor(index: GitIndex): UntrackedLookup {
  const source = index.untrackedFolders;
  const cached = untrackedLookups.get(index);
  if (cached && cached.source === source && cached.length === source.length) return cached;
  const folders = new Set<string>();
  let other: string[] | null = null;
  for (const prefix of source) {
    if (prefix.length > 1 && prefix.endsWith('/')) {
      folders.add(prefix.slice(0, -1));
    } else {
      (other ??= []).push(prefix);
    }
  }
  const built: UntrackedLookup = {
    folders,
    other: other ?? EMPTY_PREFIXES,
    source,
    length: source.length,
  };
  untrackedLookups.set(index, built);
  return built;
}

/**
 * Turn a git status answer into what each row shows. A folder shows the most notable state of
 * anything inside it: modified before added before untracked.
 */
export function buildGitIndex(outcome: GitStatusOutcome | null | undefined): GitIndex {
  if (!outcome || outcome.status !== 'ok' || outcome.entries.length === 0) return EMPTY_GIT_INDEX;
  const files = new Map<string, GitDot>();
  const folders = new Map<string, GitDot>();
  const untrackedFolders: string[] = [];
  const untrackedFolderSet = new Set<string>();
  const raise = (path: string, dot: GitDot) => {
    const current = folders.get(path);
    if (!current || DOT_RANK[dot] > DOT_RANK[current]) folders.set(path, dot);
  };
  for (const entry of outcome.entries) {
    const path = trimEndSlashes(entry.path);
    if (!path) continue;
    const dot: GitDot = entry.status === 'deleted' ? 'modified' : entry.status;
    if (entry.dir) {
      raise(path, dot);
      if (entry.status === 'untracked') {
        untrackedFolders.push(`${path}/`);
        untrackedFolderSet.add(path);
      }
    } else if (entry.status !== 'deleted') {
      files.set(path, dot);
    }
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      raise(path.slice(0, cut), dot);
    }
  }
  const index: GitIndex = { files, folders, untrackedFolders };
  if (untrackedFolderSet.size > 0) {
    untrackedLookups.set(index, {
      folders: untrackedFolderSet,
      other: EMPTY_PREFIXES,
      source: untrackedFolders,
      length: untrackedFolders.length,
    });
  }
  return index;
}

/** The dot of a row, from its path below the root. Null for an unchanged entry. */
export function gitDotFor(index: GitIndex, relative: string | null, isFolder: boolean): GitDot | null {
  if (!relative) return null;
  // Git reports a changed submodule, which is a folder here, the way it reports a file.
  const direct = (isFolder ? index.folders.get(relative) : undefined) ?? index.files.get(relative);
  if (direct) return direct;
  if (index.untrackedFolders.length === 0) return null;
  const { folders, other } = untrackedLookupFor(index);
  if (folders.size > 0) {
    for (let cut = relative.lastIndexOf('/'); cut > 0; cut = relative.lastIndexOf('/', cut - 1)) {
      if (folders.has(relative.slice(0, cut))) return 'untracked';
    }
  }
  return other.length > 0 && other.some((prefix) => relative.startsWith(prefix)) ? 'untracked' : null;
}

export const GIT_DOT_LABELS: Record<GitDot, string> = {
  modified: 'Modified',
  added: 'Added',
  untracked: 'Untracked',
};

/** The words for a dot: a file's own state, or what a folder contains. */
export function gitDotLabel(dot: GitDot, isFolder: boolean): string {
  return isFolder ? `Contains ${GIT_DOT_LABELS[dot].toLowerCase()} files` : GIT_DOT_LABELS[dot];
}

// --- Filter results -------------------------------------------------------------------------

/** One entry of the project file search, as the backend answers (`project_files.rs`). */
export interface FoundEntry {
  /** Path below the folder that was searched, with forward slashes. */
  path: string;
  name: string;
  kind: 'file' | 'folder';
  size: number | null;
  /** Full path on the host. */
  hostPath: string;
}

export interface FilterRow {
  key: string;
  entry: DirEntry;
  /** Path below the root, as it is shown and copied. */
  relative: string;
  /** The folder the entry is in, below the root; empty at the top. */
  folder: string;
}

/** The rows a filter shows: every match as one flat line that says which folder it is in. */
export function filterRows(found: readonly FoundEntry[]): FilterRow[] {
  return found.map((item) => {
    const cut = item.path.lastIndexOf('/');
    return {
      key: item.hostPath,
      entry: {
        name: item.name,
        path: item.hostPath,
        kind: item.kind,
        size: item.size,
        hidden: false,
      },
      relative: item.path,
      folder: cut > 0 ? item.path.slice(0, cut) : '',
    };
  });
}

// --- Words ----------------------------------------------------------------------------------

/** The words of a state with nothing to list, for a listing that is not `ok`. */
export function describeListingProblem(listing: Pick<DirListing, 'status' | 'reason'>): ExplorerProblem {
  const reason = listing.reason?.trim() || '';
  switch (listing.status) {
    case 'missing':
      return {
        title: 'Folder not found',
        detail: reason || 'This folder was not found. It may have been moved, renamed or deleted.',
        retry: true,
      };
    case 'denied':
      return {
        title: 'This folder is not listed here',
        detail: reason || 'This folder cannot be opened.',
        retry: false,
      };
    case 'invalid':
      return {
        title: 'This folder cannot be opened',
        detail: reason || 'This is not a valid folder path.',
        retry: false,
      };
    case 'no_bridge':
      return {
        title: 'This host cannot list files yet',
        detail:
          reason ||
          "This host's gateway does not list files. Install or update the optional iris-gateway-bridge plugin on that host to browse its files here.",
        retry: true,
      };
    case 'unreachable':
      return {
        title: 'Host not reachable',
        detail: reason || 'The host could not be reached. Check that its gateway is running.',
        retry: true,
      };
    default:
      return {
        title: 'Could not list this folder',
        detail: reason || 'Something went wrong while reading this folder.',
        retry: true,
      };
  }
}
