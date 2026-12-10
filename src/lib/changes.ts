/**
 * Changes: what the Changes tab of the right rail shows about the session on screen.
 *
 * The types of the backend's answers (`workspace_files.rs`), the words of every state the list
 * of changed files can be in, and which project a scratchpad note belongs to. Plain TypeScript
 * with no Svelte or DOM dependency; the tab itself is imported on demand (`rightRailTabs.ts`).
 */
import { UNASSIGNED_GROUP_KEY, isWorkingStatus } from './sessions';
import type { ProjectConfig, SessionStatus, SessionSummary } from './types';

// --- Changed files ----------------------------------------------------------------------

export type ChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted';

export interface ChangedFile {
  /** Path below the repository root, with forward slashes. */
  path: string;
  /** The earlier path of a renamed or copied file. */
  oldPath: string | null;
  kind: ChangeKind;
  staged: boolean;
  /** Lines added and deleted since the last commit; null when they were not counted. */
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

export type ChangesStatus =
  | 'ok'
  | 'no_folder'
  | 'not_repo'
  | 'no_git'
  | 'no_bridge'
  | 'unreachable'
  | 'error';

export interface SessionChanges {
  status: ChangesStatus;
  /** The repository root, which a diff is asked for with. */
  root: string | null;
  branch: string | null;
  files: ChangedFile[];
  /** There are more changed files than are listed. */
  truncated: boolean;
  /** The repository is on the computer Iris runs on. */
  local: boolean;
  reason: string | null;
}

export type ChangeDiffStatus =
  | 'ok'
  | 'empty'
  | 'too_large'
  | 'denied'
  | 'invalid'
  | 'missing'
  | 'not_repo'
  | 'no_git'
  | 'no_bridge'
  | 'unreachable'
  | 'error';

export interface ChangeDiff {
  status: ChangeDiffStatus;
  path: string;
  diff: string | null;
  reason: string | null;
}

/** An answer that only says why there is no list. */
export function failedChanges(status: Exclude<ChangesStatus, 'ok'>, reason: string): SessionChanges {
  return { status, root: null, branch: null, files: [], truncated: false, local: false, reason };
}

export interface ChangesNotice {
  /** The state, for styling and tests: a status, or `clean` / `no_session`. */
  kind: Exclude<ChangesStatus, 'ok'> | 'clean' | 'no_session';
  title: string;
  detail: string;
}

export const NO_SESSION_NOTICE: ChangesNotice = {
  kind: 'no_session',
  title: 'No session open',
  detail: 'Open a session to see the files it changed.',
};

/** The words shown instead of a list, or null when there are changed files to list. */
export function describeChanges(changes: SessionChanges): ChangesNotice | null {
  const reason = changes.reason?.trim() || '';
  const where = changes.local ? 'on this computer' : "on the session's host";
  switch (changes.status) {
    case 'ok':
      if (changes.files.length > 0) return null;
      return {
        kind: 'clean',
        title: 'No changes',
        detail: changes.branch
          ? `Nothing differs from the last commit on ${changes.branch}.`
          : 'Nothing differs from the last commit.',
      };
    case 'no_folder':
      return {
        kind: 'no_folder',
        title: 'No project folder',
        detail:
          reason ||
          `This session has no project folder ${where}, so there is no repository to look at.`,
      };
    case 'not_repo':
      return {
        kind: 'not_repo',
        title: 'Not a git repository',
        detail:
          reason ||
          "This session's folder is not inside a git repository, so there are no changes to list.",
      };
    case 'no_git':
      return {
        kind: 'no_git',
        title: 'Git is not installed',
        detail:
          reason ||
          `Iris lists changes with git, which was not found ${where}. Install git, then refresh.`,
      };
    case 'no_bridge':
      return {
        kind: 'no_bridge',
        title: 'Changes are not available for this host',
        detail:
          reason ||
          'This session runs on another computer, and its gateway does not report changed files. Install or update the optional iris-gateway-bridge plugin on that host to see them here.',
      };
    case 'unreachable':
      return {
        kind: 'unreachable',
        title: 'Host not reachable',
        detail: reason || 'The host could not be reached. Check that its gateway is running.',
      };
    default:
      return {
        kind: 'error',
        title: 'Could not read the changes',
        detail: reason || 'Something went wrong while asking git for the changes.',
      };
  }
}

/** Why a file's diff is not shown, for an answer that is not `ok`. */
export function describeDiffProblem(diff: ChangeDiff): string {
  const reason = diff.reason?.trim();
  if (reason) return reason;
  switch (diff.status) {
    case 'empty':
      return 'This file has no differences that can be shown as text.';
    case 'too_large':
      return 'This diff is too large to show.';
    case 'denied':
      return 'Iris does not show files that usually hold passwords or keys.';
    case 'missing':
      return 'This file was not found. It may have been moved or deleted.';
    case 'no_bridge':
      return "This host's gateway does not offer diffs.";
    case 'unreachable':
      return 'The host could not be reached.';
    default:
      return 'This diff could not be read.';
  }
}

export type ChangeTone = 'ok' | 'warn' | 'err' | 'info' | 'accent';

export interface ChangeBadge {
  letter: string;
  label: string;
  tone: ChangeTone;
}

const BADGES: Record<ChangeKind, ChangeBadge> = {
  modified: { letter: 'M', label: 'Modified', tone: 'warn' },
  added: { letter: 'A', label: 'Added', tone: 'ok' },
  deleted: { letter: 'D', label: 'Deleted', tone: 'err' },
  renamed: { letter: 'R', label: 'Renamed', tone: 'info' },
  copied: { letter: 'C', label: 'Copied', tone: 'info' },
  untracked: { letter: '?', label: 'Untracked (new, not added to git)', tone: 'accent' },
  conflicted: { letter: '!', label: 'Conflicted', tone: 'err' },
};

export function changeBadge(kind: ChangeKind): ChangeBadge {
  return BADGES[kind] ?? BADGES.modified;
}

/** A path as it is shown in a row: its folder (with the trailing slash) and its name. */
export function splitChangePath(path: string): { dir: string; name: string } {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? { dir: '', name: path } : { dir: path.slice(0, cut + 1), name: path.slice(cut + 1) };
}

/** Lines added and deleted over every listed file whose lines were counted. */
export function changeTotals(files: readonly ChangedFile[]): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const file of files) {
    added += file.added ?? 0;
    deleted += file.deleted ?? 0;
  }
  return { added, deleted };
}

/** `3 changed files`, with `+` when the list was cut. */
export function changeCountLabel(changes: SessionChanges): string {
  const count = changes.files.length;
  return `${count}${changes.truncated ? '+' : ''} changed ${count === 1 ? 'file' : 'files'}`;
}

/** The name of a diff on the Artifacts shelf. */
export function diffTitle(file: Pick<ChangedFile, 'path'>): string {
  return `${splitChangePath(file.path).name} (diff)`;
}

/** The shelf id of a file's diff, so that opening it again replaces the earlier one. */
export function diffArtifactId(root: string, file: Pick<ChangedFile, 'path'>): string {
  return `diff\n${root}\n${file.path}`;
}

/** Whether a session's turn just finished: it was working and no longer is. */
export function turnJustFinished(before: SessionStatus | null, now: SessionStatus | null): boolean {
  return before !== null && now !== null && isWorkingStatus(before) && !isWorkingStatus(now);
}

/** The folder git is asked about: the repository root the gateway recorded, else the session folder. */
export function changesFolder(
  session: Pick<SessionSummary, 'cwd' | 'gitRepoRoot'> | null | undefined,
): string | null {
  return session?.gitRepoRoot?.trim() || session?.cwd?.trim() || null;
}

// --- Scratchpad -------------------------------------------------------------------------

/** How long after the last keystroke a note is saved. */
export const NOTE_SAVE_DELAY_MS = 700;

/** The project a scratchpad note belongs to. */
export interface ScratchpadProject {
  /** Safe as a file name: the note is stored as `notes/<id>.md`. */
  id: string;
  name: string;
}

/** File names Windows reserves, whatever their extension. */
const RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

const MAX_NOTE_ID_CHARS = 60;

/** A short, stable mark of a text (FNV-1a), so that two names that clean to one id stay apart. */
function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * The file-name-safe id a project's note is stored under: lower-case letters, digits, `-`,
 * `_` and `.` only. A configured project id normally passes unchanged. Anything else is
 * cleaned, and gets a short mark of the original so that different names cannot share a note.
 * Null when there is nothing to make an id from.
 */
export function noteProjectId(raw: string | null | undefined): string | null {
  const lower = (raw ?? '').trim().toLowerCase();
  if (!lower) return null;
  let id = lower
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .slice(0, MAX_NOTE_ID_CHARS)
    .replace(/^[-.]+|[-.]+$/g, '');
  if (id !== lower) id = `${id || 'project'}-${shortHash(lower)}`;
  if (RESERVED_NAMES.has(id.split('.')[0])) id = `p-${id}`;
  return id;
}

/**
 * The project whose note is shown beside a session: the configured project the session is
 * listed under, else the project named after its folder. Null for a session with no project.
 */
export function scratchpadProject(
  session: Pick<SessionSummary, 'projectName'> | null | undefined,
  projects: readonly ProjectConfig[],
): ScratchpadProject | null {
  const name = session?.projectName?.trim() ?? '';
  const key = name.toLowerCase();
  if (!key || key === UNASSIGNED_GROUP_KEY) return null;
  const configured = projects.find((project) => project.name.trim().toLowerCase() === key);
  const id = noteProjectId(configured?.id ?? name);
  return id ? { id, name: configured?.name.trim() || name } : null;
}
