/**
 * Which files a chat's own git commands are known to have committed.
 *
 * Git's list of changes cannot tell a committed file from one whose edit was undone: both are
 * simply absent. This reads the shell commands of the transcript and what git answered, and
 * counts a file as committed only on proof. A commit counts when git printed its summary, and a
 * file belongs to it when
 *
 * - git named it there (`create mode`, `delete mode`, `rename`),
 * - the commit took exactly the files that were staged by name, and as many as were named, or
 * - `git status` had just listed it as changed and it was staged by name or with everything.
 *
 * Anything else stays unconfirmed: a quiet commit, one made outside the chat, or one whose files
 * git did not say. Editing a file again, or a command that puts files back, ends the proof.
 *
 * Plain TypeScript; paths are compared as the keys the caller's `resolve` gives.
 */
import { trimEndSlashes } from './sessions';

export interface SessionCommits {
  /** Keys of files that were committed and not touched afterwards. */
  keys: readonly string[];
  /** The same for files git named by their path below the repository root, which is not known here. */
  rootPaths: readonly string[];
  /** Commits made before these messages were taken back in them. */
  undone: boolean;
}

export function hasCommitNews(commits: SessionCommits | undefined): boolean {
  return Boolean(commits && (commits.undone || commits.keys.length > 0 || commits.rootPaths.length > 0));
}

/** Whether `rootPath` names the file `key`, in a repository that holds the folder `baseKey`. */
function isRootPathOf(key: string, rootPath: string, baseKey: string | null): boolean {
  if (key === rootPath) return true;
  if (!baseKey || !key.endsWith(`/${rootPath}`)) return false;
  const root = key.slice(0, -(rootPath.length + 1));
  return baseKey === root || baseKey.startsWith(`${root}/`);
}

export function isCommitted(
  commits: SessionCommits | undefined,
  key: string,
  baseKey: string | null,
): boolean {
  if (!commits) return false;
  return (
    commits.keys.includes(key) || commits.rootPaths.some((path) => isRootPathOf(key, path, baseKey))
  );
}

/** What two stretches of a chat say together; `newerTouched` are the files edited in the newer one. */
export function mergeSessionCommits(
  older: SessionCommits | undefined,
  newer: SessionCommits | undefined,
  newerTouched: readonly string[],
  baseKey: string | null,
): SessionCommits {
  const kept = newer?.undone ? undefined : older;
  return {
    keys: [
      ...new Set([
        ...(kept?.keys ?? []).filter((key) => !newerTouched.includes(key)),
        ...(newer?.keys ?? []),
      ]),
    ],
    rootPaths: [
      ...new Set([
        ...(kept?.rootPaths ?? []).filter(
          (path) => !newerTouched.some((key) => isRootPathOf(key, path, baseKey)),
        ),
        ...(newer?.rootPaths ?? []),
      ]),
    ],
    undone: Boolean(older?.undone || newer?.undone),
  };
}

// --- Reading commands -------------------------------------------------------------------

/** Splits a command line into its commands, each a list of words. Quotes are taken off. */
export function splitShellCommands(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = '';
  let started = false;
  let quote: string | null = null;

  const endWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"' && (next === '"' || next === '\\')) word += text[(i += 1)];
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (char === '\\' && (next === '\n' || next === '\r')) {
      i += next === '\r' && text[i + 2] === '\n' ? 2 : 1;
    } else if (char === '\\' && next === ' ') {
      word += ' ';
      started = true;
      i += 1;
    } else if (char === '\n' || char === '\r' || char === ';' || char === '|' || char === '&') {
      endCommand();
    } else if (char === ' ' || char === '\t') {
      endWord();
    } else {
      word += char;
      started = true;
    }
  }
  endCommand();
  return commands;
}

interface GitCommand {
  sub: string;
  args: string[];
  dir: string | null;
}

function parseGitCommand(words: readonly string[]): GitCommand | null {
  let i = 0;
  while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) i += 1;
  if (!/^git(?:\.exe)?$/i.test(words[i] ?? '')) return null;
  i += 1;
  let dir: string | null = null;
  while (i < words.length && words[i].startsWith('-')) {
    if (words[i] === '-C') dir = words[i + 1] ?? null;
    i += words[i] === '-C' || words[i] === '-c' ? 2 : 1;
  }
  return i < words.length ? { sub: words[i], args: words.slice(i + 1), dir } : null;
}

const LONG_OPTIONS_WITH_VALUE = new Set([
  '--message',
  '--file',
  '--author',
  '--date',
  '--template',
  '--trailer',
  '--cleanup',
  '--fixup',
  '--squash',
  '--reuse-message',
  '--reedit-message',
]);

function parseCommitArgs(args: readonly string[]): { all: boolean; amend: boolean; paths: string[] } {
  const paths: string[] = [];
  let all = false;
  let amend = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      if (arg === '--all') all = true;
      if (arg === '--amend') amend = true;
      if (LONG_OPTIONS_WITH_VALUE.has(arg)) i += 1;
    } else if (arg.startsWith('-')) {
      for (let at = 1; at < arg.length; at += 1) {
        if (arg[at] === 'a') all = true;
        if ('mFCct'.includes(arg[at])) {
          if (at === arg.length - 1) i += 1;
          break;
        }
        if ('Su'.includes(arg[at])) break;
      }
    } else {
      paths.push(arg);
    }
  }
  return { all, amend, paths };
}

// --- Reading git's answers --------------------------------------------------------------

const COMMIT_HEADER = /^\[[^\]\n]+ [0-9a-f]{7,64}\] /;

interface CommitSummary {
  fileCount: number;
  /** Paths below the repository root. */
  paths: string[];
}

/** The new path in `folder/{old => new}/file` or `old => new`, read in one pass over the text. */
function renameTarget(text: string): string | undefined {
  const close = text.lastIndexOf('}');
  const arrow = close < 4 ? -1 : text.lastIndexOf(' => ', close - 4);
  const open = arrow < 1 ? -1 : text.lastIndexOf('{', arrow - 1);
  if (open < 0) return text.split(' => ')[1];
  return (text.slice(0, open) + text.slice(arrow + 4, close) + text.slice(close + 1)).replace(/\/{2,}/g, '/');
}

/** The summaries `git commit` printed, in order. */
function parseCommitSummaries(output: string): CommitSummary[] {
  const summaries: CommitSummary[] = [];
  let current: CommitSummary | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (COMMIT_HEADER.test(line)) {
      current = { fileCount: 0, paths: [] };
      summaries.push(current);
      continue;
    }
    if (!current) continue;
    const count = /^\s*(\d+) files? changed\b/.exec(line);
    if (count) {
      // Only the first belongs to the commit: a `git show` may follow it.
      current.fileCount ||= Number(count[1]);
      continue;
    }
    const mode = /^ (?:create|delete) mode \d+ (.+)$/.exec(line);
    if (mode) {
      current.paths.push(mode[1]);
      continue;
    }
    const rename = /^ rename (.+) \(\d+%\)$/.exec(line);
    if (rename) {
      const target = renameTarget(rename[1]);
      if (target) current.paths.push(target);
    }
  }
  return summaries;
}

/** Tracked files `git status` lists as changed, in its long and its short form. */
function parseStatusPaths(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (COMMIT_HEADER.test(line)) break;
    const match =
      /^\s+(?:modified|new file|deleted|renamed):\s+(.+)$/.exec(line) ??
      /^ ?[MADRC]{1,2} +(\S.*)$/.exec(line);
    if (match) paths.push(match[1].split(' -> ').pop()!.trim());
  }
  return paths;
}

// --- Following a chat -------------------------------------------------------------------

/** Commands that change nothing in the working folder, so a `git status` before them still holds. */
const HARMLESS_COMMANDS = new Set(['echo', 'pwd', 'ls', 'cat', 'head', 'tail', 'true']);

const CHANGES_FOLDER = /^(?:cd|pushd|popd|set-location)$/i;

/** Git commands that can put a file back or empty the staging area. */
const PUTS_BACK = new Set([
  'checkout',
  'switch',
  'restore',
  'reset',
  'stash',
  'clean',
  'rm',
  'mv',
  'apply',
  'merge',
  'rebase',
  'pull',
  'revert',
  'cherry-pick',
]);

export interface CommitTracker {
  /** A tool other than the shell changed these files. */
  touched(keys: readonly string[]): void;
  /** The shell ran `command`, starting in `dir` when that is known. */
  ran(command: string, output: string, dir: string | null): void;
  result(): SessionCommits;
}

/**
 * @param resolve The key of a path, seen from `dir` or, without one, from the chat's folder.
 * @param baseKey The key of the chat's folder.
 */
export function createCommitTracker(
  resolve: (path: string, dir: string | null) => string,
  baseKey: string | null,
): CommitTracker {
  const committed = new Set<string>();
  const committedRootPaths = new Set<string>();
  let undone = false;

  // Since the last commit: what was staged, and what git listed as changed.
  const named = new Set<string>();
  const listed = new Set<string>();
  let everything = false;
  /** Something other than a single file was staged, so the names cannot be counted. */
  let uncountable = false;

  function forgetPending() {
    named.clear();
    listed.clear();
    everything = false;
    uncountable = false;
  }

  /** The commands of `text`, each with the folder it runs in. */
  function locateCommands(text: string, startDir: string | null) {
    let dir = startDir;
    const left: (string | null)[] = [];
    return splitShellCommands(text).map((words) => {
      const git = parseGitCommand(words);
      if (/^popd$/i.test(words[0])) {
        if (left.length > 0) dir = left.pop()!;
      } else if (CHANGES_FOLDER.test(words[0]) && words[1]) {
        if (/^pushd$/i.test(words[0])) left.push(dir);
        dir = resolve(words[1], dir);
      }
      return { words, git, dir: git?.dir ? resolve(git.dir, dir) : dir };
    });
  }

  /** The folder the paths of a `git status` start from. */
  function statusDir(git: GitCommand, dir: string | null): string | null {
    // `--porcelain` counts from the repository root, for which the chat's folder stands in.
    const fromRoot = git.args.some((arg) => /^--porcelain(?:=|$)/.test(arg));
    return fromRoot ? baseKey : (dir ?? baseKey);
  }

  function stage(path: string, dir: string | null) {
    const name = trimEndSlashes(path, '/\\').split(/[\\/]/).pop() ?? '';
    // A folder or a pattern stands for any number of files, so it cannot be counted.
    if (path === '.' || path === ':/') {
      everything = true;
      return;
    }
    if (/[*?[]/.test(path) || /[\\/]$/.test(path) || !name.includes('.')) uncountable = true;
    named.add(resolve(path, dir));
  }

  function commit(command: GitCommand, dir: string | null, summary: CommitSummary | null) {
    const { all, amend, paths } = parseCommitArgs(command.args);
    if (paths.length > 0) {
      named.clear();
      everything = false;
      uncountable = false;
      for (const path of paths) stage(path, dir);
    }
    if (summary) {
      for (const path of summary.paths) committedRootPaths.add(resolve(path, '/').replace(/^\//, ''));
      const takesAll = all || everything;
      if (!amend && !takesAll && !uncountable && named.size === summary.fileCount) {
        for (const key of named) committed.add(key);
      }
      if (!amend && summary.fileCount >= listed.size) {
        for (const key of listed) if (takesAll || named.has(key)) committed.add(key);
      }
    }
    forgetPending();
  }

  return {
    touched(keys) {
      for (const key of keys) {
        committed.delete(key);
        named.delete(key);
        listed.delete(key);
        for (const path of committedRootPaths) {
          if (isRootPathOf(key, path, baseKey)) committedRootPaths.delete(path);
        }
      }
    },

    ran(text, output, startDir) {
      const commands = locateCommands(text, startDir);
      const summaries = parseCommitSummaries(output);
      const commits = commands.filter(({ git }) => git?.sub === 'commit').length;
      // With a commit that printed nothing it is not clear which summary belongs to which.
      const matched = commits === summaries.length;
      let nextSummary = 0;

      // The output does not say which `git status` a line is from, so they must share a folder.
      const statusDirs = new Set(
        commands.filter(({ git }) => git?.sub === 'status').map(({ git, dir }) => statusDir(git!, dir)),
      );
      if (statusDirs.size === 1) {
        const [dir] = statusDirs;
        for (const path of parseStatusPaths(output)) listed.add(resolve(path, dir));
      }

      for (const { words, git, dir: gitDir } of commands) {
        if (!git) {
          if (!CHANGES_FOLDER.test(words[0]) && !HARMLESS_COMMANDS.has(words[0])) listed.clear();
          continue;
        }
        if (git.sub === 'add' || git.sub === 'stage') {
          for (const arg of git.args) {
            if (/^(?:-A|--all|-u|--update)$/.test(arg)) everything = true;
            else if (!arg.startsWith('-')) stage(arg, gitDir);
          }
        } else if (git.sub === 'commit') {
          commit(git, gitDir, matched ? summaries[nextSummary++] : null);
        } else if (PUTS_BACK.has(git.sub)) {
          forgetPending();
          const target = git.args.find((arg) => !arg.startsWith('-') || arg === '--');
          const movesBranch = git.sub === 'reset' && target && target !== '--' && target !== 'HEAD';
          if (movesBranch || git.sub === 'revert') {
            undone = true;
            committed.clear();
            committedRootPaths.clear();
          }
        }
      }
    },

    result: () => ({ keys: [...committed], rootPaths: [...committedRootPaths], undone }),
  };
}
