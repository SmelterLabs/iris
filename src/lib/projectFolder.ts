/**
 * Pure logic of the folder chooser: where a folder is picked from, how a chosen folder is
 * judged, the display name a new project gets, and the state of the in-app folder browser
 * used for a host on another computer. No Svelte, DOM or IPC here.
 */
import { normalizePathKey } from './sessions';
import { isLocalBaseUrl } from './settings/workspace';
import type { ProjectConfig } from './types';

// --- Types shared with the Rust commands (src-tauri/src/folders.rs) -----------------------

export type FolderStatus =
  | 'ok'
  | 'missing'
  | 'not_a_directory'
  | 'denied'
  | 'invalid'
  /** The host's gateway has no folder route (the bridge plugin is absent or outdated). */
  | 'no_bridge'
  /** The host could not be asked at all. */
  | 'unreachable';

export interface GitInfo {
  isRepo: boolean;
  isRoot: boolean;
  branch: string | null;
}

export interface FolderCheck {
  status: FolderStatus;
  message: string | null;
  path: string;
  git: GitInfo;
}

export interface FolderEntry {
  name: string;
  path: string;
}

export interface FolderListing {
  path: string;
  name: string;
  parent: string | null;
  separator: string;
  home: string | null;
  roots: string[];
  entries: FolderEntry[];
  truncated: boolean;
  git: GitInfo;
}

export interface FolderListingOutcome {
  status: FolderStatus;
  message: string | null;
  listing: FolderListing | null;
}

/** The host a folder lives on, as far as the chooser needs to know it. */
export interface FolderHost {
  id: string;
  name: string;
  baseUrl: string;
}

// --- Where a folder is picked from --------------------------------------------------------

/** `native`: the system folder dialog. `remote`: the in-app browser backed by the gateway. */
export type FolderSource = 'native' | 'remote';

/**
 * A host whose gateway address is a loopback address runs on this computer, so its folders
 * are this computer's folders. No host at all also means this computer.
 */
export function folderSourceForHost(host: Pick<FolderHost, 'baseUrl'> | null | undefined): FolderSource {
  return !host || isLocalBaseUrl(host.baseUrl) ? 'native' : 'remote';
}

/**
 * The host a new project's folder is looked for on when the dialog opens: the host the
 * sidebar is filtered to, else the first host on this computer, else the first host.
 */
export function defaultFolderHostId(
  hosts: readonly FolderHost[],
  preferredId: string | null | undefined,
): string | null {
  if (preferredId && hosts.some((h) => h.id === preferredId)) return preferredId;
  return (hosts.find((h) => folderSourceForHost(h) === 'native') ?? hosts[0])?.id ?? null;
}

/** The first configured host that runs on this computer, where a dropped folder belongs. */
export function localHostId(hosts: readonly FolderHost[]): string | null {
  return hosts.find((h) => folderSourceForHost(h) === 'native')?.id ?? null;
}

// --- Paths --------------------------------------------------------------------------------

const DRIVE_ROOT = /^[A-Za-z]:[\\/]?$/;

/** Trimmed, without trailing separators; a bare root (`/`, `C:\`) is kept as it is. */
export function cleanFolderPath(raw: string): string {
  const trimmed = raw.trim();
  const cut = trimmed.replace(/[\\/]+$/, '');
  if (cut === '' || cut.endsWith(':')) return trimmed.slice(0, cut.length + 1);
  return cut;
}

/** True for a full path: `/…`, `C:\…`, `C:/…` or a network share `\\server\share`. */
export function isAbsoluteFolderPath(raw: string): boolean {
  const path = raw.trim();
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/]+[^\\/]+/.test(path);
}

function separatorOf(path: string): string {
  return path.includes('\\') && !path.startsWith('/') ? '\\' : '/';
}

/** The folder's own name; a root is named by itself (`/`, `C:`). */
export function folderName(raw: string): string {
  const path = cleanFolderPath(raw);
  if (path === '/' || path === '') return path;
  if (DRIVE_ROOT.test(path)) return path.slice(0, 2);
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** The folder one level up, or null at the top of a disk. */
export function parentFolder(raw: string): string | null {
  const path = cleanFolderPath(raw);
  if (path === '' || path === '/' || DRIVE_ROOT.test(path)) return null;
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (cut < 0) return null;
  if (cut === 0) return path[0];
  const parent = path.slice(0, cut);
  // "C:" alone would mean "the current folder on C", so a drive keeps its separator.
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${path[cut]}`;
  // `\\server\share` is the top of a network share.
  if (/^\\\\[^\\/]*$/.test(parent)) return null;
  return parent;
}

export interface Crumb {
  label: string;
  path: string;
}

/** One step per folder from the top of the disk down to `path`, for the browser's breadcrumb. */
export function breadcrumbs(raw: string, separator?: string): Crumb[] {
  const path = cleanFolderPath(raw);
  if (!path) return [];
  const sep = separator === '\\' || separator === '/' ? separator : separatorOf(path);
  const crumbs: Crumb[] = [];
  let rest: string[];
  let base: string;

  const share = /^\\\\([^\\/]+)[\\/]+([^\\/]+)/.exec(path);
  if (path.startsWith('/')) {
    crumbs.push({ label: '/', path: '/' });
    base = '';
    rest = path.split('/').filter(Boolean);
  } else if (share) {
    base = `\\\\${share[1]}\\${share[2]}`;
    crumbs.push({ label: base, path: base });
    rest = path.slice(share[0].length).split(/[\\/]/).filter(Boolean);
  } else {
    const parts = path.split(/[\\/]/).filter(Boolean);
    base = parts[0] ?? '';
    crumbs.push({ label: base, path: `${base}${sep}` });
    rest = parts.slice(1);
  }
  for (const part of rest) {
    base = `${base}${sep}${part}`;
    crumbs.push({ label: part, path: base });
  }
  return crumbs;
}

// --- Projects -----------------------------------------------------------------------------

/** The configured project whose folder is exactly this one, if any. */
export function findProjectByFolder(
  path: string,
  projects: readonly ProjectConfig[],
  excludeId: string | null = null,
): ProjectConfig | null {
  const key = path.trim() ? normalizePathKey(path) : '';
  if (!key) return null;
  return projects.find((p) => p.id !== excludeId && normalizePathKey(p.path) === key) ?? null;
}

/** The display name offered for a folder: the folder's own name. */
export function suggestProjectName(path: string): string {
  const name = folderName(path);
  return name === '/' ? '' : name;
}

/**
 * The display name after the folder changed. A name the user typed is kept; an empty name or
 * one that was only ever the suggestion follows the new folder.
 */
export function nextProjectName(current: string, previousSuggestion: string, newPath: string): string {
  const typed = current.trim();
  if (typed && typed !== previousSuggestion.trim()) return current;
  return suggestProjectName(newPath);
}

/** The folder to act on from a drop: the first item dropped. Null when nothing usable came. */
export function pickDroppedFolder(paths: readonly string[] | null | undefined): string | null {
  const first = paths?.map((p) => p.trim()).find(Boolean);
  return first ? cleanFolderPath(first) : null;
}

// --- Judging a chosen folder --------------------------------------------------------------

export type Tone = 'ok' | 'warn' | 'err' | 'dim';

export type FolderVerdictState =
  /** No folder chosen yet. */
  | 'empty'
  /** Chosen, the answer about it has not arrived yet. */
  | 'checking'
  /** Exists and is a folder. */
  | 'valid'
  /** Could not be checked; saved as typed. */
  | 'unverified'
  /** Already a project. */
  | 'duplicate'
  | 'error';

export interface FolderVerdict {
  state: FolderVerdictState;
  tone: Tone;
  /** One line for under the control. Empty for `empty`. */
  message: string;
  /** Whether the folder may be saved. */
  canUse: boolean;
  /** The project that already uses the folder, for `duplicate`. */
  duplicate: ProjectConfig | null;
  /** "Git repository, branch main" and the like; null when not known. */
  git: string | null;
}

export function describeGit(git: GitInfo | null | undefined): string | null {
  if (!git) return null;
  if (!git.isRepo) return 'Not a git repository';
  const where = git.isRoot ? 'Git repository' : 'Inside a git repository';
  return git.branch ? `${where}, branch ${git.branch}` : `${where}, no branch checked out`;
}

export const FULL_PATH_HINT =
  'Enter the full path, for example /workspace/demo-app or C:\\workspace\\demo-app.';

function verdict(
  state: FolderVerdictState,
  tone: Tone,
  message: string,
  canUse: boolean,
  extra: Partial<Pick<FolderVerdict, 'duplicate' | 'git'>> = {},
): FolderVerdict {
  return { state, tone, message, canUse, duplicate: null, git: null, ...extra };
}

export interface FolderVerdictInput {
  path: string;
  /** The answer about this very folder, or null while it has not arrived. */
  check: FolderCheck | null;
  /** Name of the host the folder is on; null means this computer. */
  hostName?: string | null;
  /** Configured projects; leave out where a folder may be used by several things. */
  projects?: readonly ProjectConfig[];
  /** The project being edited, which may keep its own folder. */
  excludeProjectId?: string | null;
  /**
   * The folder as it was saved before. A saved folder that cannot be found is only warned
   * about and can be kept, because it may be on a host other than the one being asked.
   */
  baseline?: string | null;
}

/** Decide what to say about a chosen folder and whether it may be saved. */
export function evaluateFolder(input: FolderVerdictInput): FolderVerdict {
  const path = cleanFolderPath(input.path);
  if (!path) return verdict('empty', 'dim', '', false);
  if (!isAbsoluteFolderPath(path)) return verdict('error', 'err', FULL_PATH_HINT, false);

  const duplicate = input.projects
    ? findProjectByFolder(path, input.projects, input.excludeProjectId ?? null)
    : null;
  if (duplicate) {
    return verdict(
      'duplicate',
      'warn',
      `This folder is already the project "${duplicate.name}".`,
      false,
      { duplicate },
    );
  }

  const check = input.check;
  if (!check) return verdict('checking', 'dim', 'Checking the folder…', false);

  const where = input.hostName ? ` on ${input.hostName}` : '';
  const unchanged =
    Boolean(input.baseline?.trim()) && normalizePathKey(input.baseline ?? '') === normalizePathKey(path);
  /** A problem with a folder that was already saved is reported without blocking the save. */
  const problem = (message: string): FolderVerdict =>
    unchanged
      ? verdict('unverified', 'warn', `${message} It is kept as saved.`, true)
      : verdict('error', 'err', message, false);

  switch (check.status) {
    case 'ok': {
      const git = describeGit(check.git);
      return verdict('valid', 'ok', 'Folder found.', true, { git });
    }
    case 'missing':
      return problem(`This folder does not exist${where}.`);
    case 'not_a_directory':
      return problem('This is a file, not a folder.');
    case 'denied':
      return problem(`This folder cannot be opened${where}: access is denied.`);
    case 'invalid':
      return problem(check.message?.trim() || `This path cannot be used${where}. ${FULL_PATH_HINT}`);
    case 'no_bridge':
      // The chooser explains the missing plugin next to the typed field; this line stays short.
      return verdict(
        'unverified',
        'warn',
        `Not checked, because Iris cannot look at folders${where}. The path is saved as typed.`,
        true,
      );
    case 'unreachable':
    default:
      return verdict(
        'unverified',
        'warn',
        `Not checked: ${check.message?.trim() || `the host${where} did not answer.`} The path is saved as typed.`,
        true,
      );
  }
}

// --- The in-app folder browser ------------------------------------------------------------

export type BrowserPhase =
  /** Asking the host. */
  | 'loading'
  /** A folder is listed. */
  | 'ready'
  /** The host's gateway cannot list folders; the caller falls back to a typed path. */
  | 'no_bridge'
  /** The request failed and there is nothing to show. */
  | 'failed';

export interface BrowserState {
  phase: BrowserPhase;
  /** The folder currently shown. Kept when a later request fails, so the user can go on. */
  listing: FolderListing | null;
  /** Why the last request failed, shown above the list. */
  error: string | null;
}

export const INITIAL_BROWSER_STATE: BrowserState = { phase: 'loading', listing: null, error: null };

/** Words for a listing that did not come back. */
export function describeListingFailure(
  outcome: Pick<FolderListingOutcome, 'status' | 'message'>,
  hostName: string,
): string {
  switch (outcome.status) {
    case 'missing':
      return `That folder does not exist on ${hostName}.`;
    case 'not_a_directory':
      return 'That is a file, not a folder.';
    case 'denied':
      return `That folder cannot be opened on ${hostName}: access is denied.`;
    case 'invalid':
      return outcome.message?.trim() || FULL_PATH_HINT;
    case 'no_bridge':
      return `The gateway on ${hostName} does not have the iris-gateway-bridge plugin, so its folders cannot be browsed.`;
    default:
      return outcome.message?.trim() || `${hostName} did not answer.`;
  }
}

/** The browser's next state once the host answered a request to open a folder. */
export function applyListingOutcome(
  previous: BrowserState,
  outcome: FolderListingOutcome,
  hostName: string,
): BrowserState {
  if (outcome.status === 'ok' && outcome.listing) {
    return { phase: 'ready', listing: outcome.listing, error: null };
  }
  if (outcome.status === 'no_bridge') {
    return { phase: 'no_bridge', listing: null, error: describeListingFailure(outcome, hostName) };
  }
  const error = describeListingFailure(outcome, hostName);
  // Stay on the folder that was open, so one bad step is not a dead end.
  return previous.listing
    ? { phase: 'ready', listing: previous.listing, error }
    : { phase: 'failed', listing: null, error };
}

/**
 * Whether opening the browser at `startPath` should be retried from the host's home folder:
 * a remembered or pre-filled folder that is gone must not leave the browser empty.
 */
export function shouldRetryFromHome(startPath: string, outcome: FolderListingOutcome): boolean {
  return (
    startPath.trim() !== '' &&
    (outcome.status === 'missing' ||
      outcome.status === 'not_a_directory' ||
      outcome.status === 'denied' ||
      outcome.status === 'invalid')
  );
}

/** Places to jump to from the browser's toolbar: the home folder and each top-level root. */
export function browserShortcuts(listing: FolderListing | null): Crumb[] {
  if (!listing) return [];
  const out: Crumb[] = [];
  if (listing.home) out.push({ label: 'Home', path: listing.home });
  for (const root of listing.roots) {
    if (!out.some((c) => normalizePathKey(c.path) === normalizePathKey(root))) {
      out.push({ label: folderName(root) || root, path: root });
    }
  }
  return out;
}
