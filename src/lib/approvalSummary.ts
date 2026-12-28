/**
 * One plain line that says what a file write waiting for approval would do, read from the
 * request itself. The gateway sends such a request as text (`command`): the operation and the
 * path on the first line, then a unified diff, a V4A patch or the new content, or a cut excerpt
 * of one of them. Anything that is not exactly one of these gets no line: a wrong summary of
 * what is approved is worse than none.
 *
 * The text also holds what the agent wrote, so it alone does not make a request a file write
 * (a shell command can begin with `patch` too): the gateway's own sentence has to name the file.
 */

import type { RunApprovalRequest } from './types';

const FILE_WRITE = /^Write to [\w -]+ file\(s\): ([^]+)$/;
const OPERATION = /^(write_file(?: \(new file\))?|patch(?: \(replace(?: all occurrences)?\))?) (\S.*)$/;
/** What the gateway puts first when it left out part of the text. */
const CUT = /^(?:full new content|full patch|replacement text): \d+ bytes, sha256 [0-9a-f]+$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

const V4A_BEGIN = /^\*\*\*\s*Begin\s+Patch\s*$/;
const V4A_END = /^\*\*\*\s*End\s+Patch\s*$/;
const V4A_FILE = /^\*\*\*\s*(Update|Add|Delete)\s+File:\s*(.+)$/;
const V4A_MOVE = /^\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)$/;
/** Files of one patch that are named; the rest is counted. */
const FILES_NAMED = 3;

interface Count {
  added: number;
  removed: number;
}

interface FileChange {
  verb: 'Edit' | 'Create' | 'Delete' | 'Move';
  path: string;
  to?: string;
}

function splitPath(path: string): { name: string; folder: string } {
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path);
  const at = windows ? Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) : path.lastIndexOf('/');
  const name = path.slice(at + 1);
  if (at < 0) return { name, folder: '' };
  const parts = path.slice(0, at).split(windows ? /[\\/]/ : '/').filter(Boolean);
  // The root and a folder directly below it are short enough to be shown whole.
  if (parts.length < (windows ? 3 : 2)) return { name, folder: path.slice(0, at) || '/' };
  return { name, folder: `…${path[at]}${parts[parts.length - 1]}` };
}

function place(path: string): string {
  const { name, folder } = splitPath(path);
  return folder ? `${name} in ${folder}` : name;
}

function countText({ added, removed }: Count): string {
  const lines = (count: number) => `${count} ${count === 1 ? 'line' : 'lines'}`;
  if (added > 0) return `${lines(added)} added${removed > 0 ? `, ${removed} removed` : ''}`;
  return removed > 0 ? `${lines(removed)} removed` : '';
}

/** The lines a unified diff adds and removes, or null unless every hunk is there in full. */
function countDiff(lines: string[]): Count | null {
  const count: Count = { added: 0, removed: 0 };
  let before = 0;
  let after = 0;
  for (const line of lines) {
    if (before === 0 && after === 0) {
      const hunk = HUNK.exec(line);
      if (!hunk) return null;
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
      continue;
    }
    const mark = line[0];
    if (mark !== '+' && mark !== '-' && mark !== ' ') return null;
    if (mark !== '+') before -= 1;
    if (mark !== '-') after -= 1;
    if (mark === '+') count.added += 1;
    if (mark === '-') count.removed += 1;
    if (before < 0 || after < 0) return null;
  }
  return before === 0 && after === 0 ? count : null;
}

/** The files and lines of a V4A patch, read as the gateway reads it when it applies one. */
function readV4a(lines: string[]): { changes: FileChange[]; count: Count } {
  const found = lines.findIndex((line) => V4A_END.test(line));
  const end = found < 0 ? lines.length : found;
  let begin = end - 1;
  while (begin >= 0 && !V4A_BEGIN.test(lines[begin])) begin -= 1;
  const changes: FileChange[] = [];
  const count: Count = { added: 0, removed: 0 };
  let takesLines = false;
  for (const line of lines.slice(begin + 1, end)) {
    const move = V4A_MOVE.exec(line);
    const file = V4A_FILE.exec(line);
    if (move) changes.push({ verb: 'Move', path: move[1].trim(), to: move[2].trim() });
    else if (file) {
      const verb = file[1] === 'Add' ? 'Create' : file[1] === 'Delete' ? 'Delete' : 'Edit';
      changes.push({ verb, path: file[2].trim() });
    }
    if (move || file) takesLines = file !== null && file[1] !== 'Delete';
    else if (takesLines && line[0] === '+') count.added += 1;
    else if (takesLines && line[0] === '-') count.removed += 1;
  }
  return { changes, count };
}

function summarizeV4a(target: string, body: string[], isNamed: (path: string) => boolean): string | null {
  const targets = target.split(', ');
  if (CUT.test(body[0] ?? '')) {
    // The files that were left out are not known, nor whether the one named is deleted.
    return targets.length === 1 && isNamed(target)
      ? `Change ${place(target)}: only part of the change is shown`
      : null;
  }
  const { changes, count } = readV4a(body);
  // The first line names every file the gateway found in the patch; both readings must agree.
  const names = (paths: string[]) => paths.map((path) => splitPath(path).name).sort().join('\n');
  const paths = changes.flatMap((change) => (change.to === undefined ? [change.path] : [change.path, change.to]));
  if (paths.length === 0 || names(paths) !== names(targets) || !paths.some(isNamed)) return null;

  // A masked key can stand for several lines.
  const counted = !body.some((line) => line.includes('[REDACTED PRIVATE KEY]'));
  const lines = counted && changes.every(({ verb }) => verb === 'Edit' || verb === 'Create') ? countText(count) : '';
  const ending = lines ? `: ${lines}` : '';
  if (changes.length === 1) {
    const [{ verb, path, to }] = changes;
    // The first line has the whole path where the patch may have a relative one.
    return to === undefined
      ? `${verb} ${place(target)}${ending}`
      : `Move ${place(targets[0])} to ${place(targets[1] ?? path)}`;
  }
  const named = changes
    .slice(0, FILES_NAMED)
    .map(({ verb, path }) => `${verb.toLowerCase()} ${splitPath(path).name}`);
  const more = changes.length - named.length;
  if (more > 0) named.push(`${more} more`);
  return `Change ${changes.length} files (${named.join(', ')})${ending}`;
}

/** The line for `approval`, or null when it is not a file write of a known shape. */
export function approvalSummary(
  approval: Pick<RunApprovalRequest, 'command' | 'description'>,
): string | null {
  const reason = FILE_WRITE.exec(approval.description ?? '');
  if (!reason || !approval.command) return null;
  const [first, ...body] = approval.command.replace(/\n+$/, '').split('\n');
  const operation = OPERATION.exec(first);
  if (!operation) return null;
  const [, kind, target] = operation;

  const reasonNames = new Set(reason[1].split(/, |\. /).map((path) => splitPath(path).name));
  const isNamed = (path: string) => reasonNames.has(splitPath(path).name);
  if (kind === 'patch') return summarizeV4a(target, body, isNamed);
  if (!isNamed(target)) return null;

  const what = `${kind === 'write_file (new file)' ? 'Create' : 'Edit'} ${place(target)}`;
  const lead = body[0] ?? '';
  if (CUT.test(lead)) return `${what}: only part of the change is shown`;
  if (body.length === 1 && lead === '(no change)') {
    return kind === 'write_file (new file)' ? `${what}: empty file` : `${what}: no change`;
  }
  if (body.length === 1 && lead === '(only line endings change)') return `${what}: only line endings change`;
  const count = countDiff(body);
  const lines = count ? countText(count) : '';
  return lines ? `${what}: ${lines}` : what;
}
