/** `committed` is said of a file only when the chat's own git output proves it. */
import { describe, expect, it } from 'vitest';
import type { SessionChanges } from './changes';
import {
  extractSessionFilesFromMessages,
  mergeExtractedSessionFiles,
  reconcileSessionChanges,
  sessionRowTag,
} from './sessionChanges';
import { splitShellCommands } from './sessionCommits';
import type { PersistedMessage } from './types';

const ROOT = '/workspace/demo-app';

let nextId = 0;
function call(name: string, args: Record<string, unknown>, result: string): PersistedMessage[] {
  const id = `call-${(nextId += 1)}`;
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    },
    { role: 'tool', tool_call_id: id, tool_name: name, content: result },
  ] as PersistedMessage[];
}
const edit = (path: string) => call('edit_file', { path }, '{"ok": true}');
const sh = (command: string, output = '', args: Record<string, unknown> = {}) =>
  call('terminal', { command, ...args }, JSON.stringify({ output, exit_code: 0 }));
const summary = (files: number, extra = '') =>
  `[main 1a2b3c4] Update\n ${files} file${files === 1 ? '' : 's'} changed, 3 insertions(+)\n${extra}`;

const CLEAN: SessionChanges = {
  status: 'ok',
  root: ROOT,
  branch: 'main',
  files: [],
  truncated: false,
  local: true,
  reason: null,
};

function tags(messages: PersistedMessage[][], changes = CLEAN, cwd = ROOT) {
  const { files } = extractSessionFilesFromMessages(messages.flat(), cwd);
  return Object.fromEntries(
    reconcileSessionChanges(files, changes, cwd).map((row) => [row.path, sessionRowTag(row)]),
  );
}

describe('a file git lists no change for', () => {
  it('reads differently after a real commit and after an undone edit', () => {
    expect(
      tags([
        edit('src/a.ts'),
        edit('src/b.ts'),
        sh('git add src/a.ts && git commit -m "Update"', summary(1)),
        sh('git checkout -- src/b.ts'),
      ]),
    ).toEqual({ 'src/a.ts': 'committed', 'src/b.ts': 'no current change' });
  });

  it('is not called committed without a commit, or by a commit that failed or stayed quiet', () => {
    expect(tags([edit('a.ts')])).toEqual({ 'a.ts': 'no current change' });
    for (const output of ['', 'nothing to commit, working tree clean', 'error: hook failed']) {
      expect(tags([edit('a.ts'), sh('git add a.ts && git commit -m x', output)])).toEqual({
        'a.ts': 'no current change',
      });
    }
  });

  it('counts the files staged by name against the ones git says it took', () => {
    // `b.ts` was put back first, so staging it added nothing.
    const messages = [edit('a.ts'), edit('b.ts'), sh('git add a.ts b.ts; git commit -m x', summary(1))];
    expect(tags(messages)).toEqual({ 'a.ts': 'no current change', 'b.ts': 'no current change' });
    // A folder can stand for any number of files.
    expect(tags([edit('a.ts'), sh('git add a.ts src && git commit -m x', summary(2))])).toEqual({
      'a.ts': 'no current change',
    });
  });

  it('believes what git names: new, deleted and renamed files, and those git status listed', () => {
    expect(
      tags([
        call('write_file', { path: 'src/new.ts' }, '{"ok": true}'),
        edit('src/to.ts'),
        edit('src/seen.ts'),
        edit('src/unseen.ts'),
        sh('git status --short', ' M src/seen.ts\n?? src/new.ts'),
        sh(
          'git add -A && git commit -m "x"',
          summary(4, ' create mode 100644 src/new.ts\n rename src/{from.ts => to.ts} (90%)\n'),
        ),
      ]),
    ).toEqual({
      'src/new.ts': 'committed',
      'src/seen.ts': 'committed',
      'src/to.ts': 'committed',
      'src/unseen.ts': 'no current change',
    });
    expect(
      tags([
        edit('a.ts'),
        sh('git status', 'Changes not staged for commit:\n\tmodified:   a.ts\n'),
        sh('git commit -am x', summary(1)),
      ]),
    ).toEqual({ 'a.ts': 'committed' });
  });

  it('ends the proof when the file is edited again or the commit is taken back', () => {
    const commit = sh('git add a.ts && git commit -m x', summary(1));
    expect(tags([edit('a.ts'), commit])).toEqual({ 'a.ts': 'committed' });
    expect(tags([edit('a.ts'), commit, edit('a.ts')])).toEqual({ 'a.ts': 'no current change' });
    expect(tags([edit('a.ts'), commit, sh('git reset --hard HEAD~1')])).toEqual({
      'a.ts': 'no current change',
    });
    expect(tags([edit('a.ts'), commit, sh('git reset --hard')])).toEqual({ 'a.ts': 'committed' });
  });

  it('does not take an amended commit or a mention of git for proof', () => {
    expect(tags([edit('a.ts'), sh('git add a.ts && git commit --amend --no-edit', summary(1))])).toEqual({
      'a.ts': 'no current change',
    });
    expect(tags([edit('a.ts'), sh('echo "git add a.ts && git commit"', summary(1))])).toEqual({
      'a.ts': 'no current change',
    });
  });

  it('follows the folder the command runs in', () => {
    const inFolder = [edit('app/a.ts'), sh('cd app && git add a.ts && git commit -m x', summary(1))];
    expect(tags(inFolder)).toEqual({ 'app/a.ts': 'committed' });
    const withWorkdir = [
      edit('app/a.ts'),
      sh('git add a.ts && git commit -m x', summary(1), { workdir: `${ROOT}/app` }),
    ];
    expect(tags(withWorkdir)).toEqual({ 'app/a.ts': 'committed' });
    // Git names new files from the repository root, wherever the chat works.
    const nested = [
      call('write_file', { path: 'a.ts' }, '{"ok": true}'),
      sh('git add -A && git commit -m x', summary(1, ' create mode 100644 app/a.ts\n')),
    ];
    expect(tags(nested, CLEAN, `${ROOT}/app`)).toEqual({ 'app/a.ts': 'committed' });
  });

  it.each([
    ['cd', 'cd app && git status --short && git add -A && git commit -m "msg"'],
    ['pushd', 'pushd app && git status --short && popd && git add -A && git commit -m "msg"'],
    ['git -C', 'git -C app status --short && git -C app add -A && git -C app commit -m "msg"'],
  ])('reads the paths of git status from the folder it ran in, after %s', (_, command) => {
    // The same name in the chat's folder is another file.
    const messages = [edit('app/a.ts'), edit('a.ts'), sh(command, ` M a.ts\n${summary(1)}`)];
    expect(tags(messages)).toEqual({ 'app/a.ts': 'committed', 'a.ts': 'no current change' });
  });

  it('follows git status into its folder when the commit comes in a later call', () => {
    for (const status of ['cd app && git status --short', 'git -C app status --short']) {
      const messages = [
        edit('app/a.ts'),
        sh(status, ' M a.ts'),
        sh('git add -A && git commit -m x', summary(1)),
      ];
      expect(tags(messages)).toEqual({ 'app/a.ts': 'committed' });
    }
  });

  it('reads --porcelain paths from the root, and none when git status ran in two folders', () => {
    const commit = sh('git add -A && git commit -m x', summary(1));
    expect(
      tags([edit('app/a.ts'), sh('cd app && git status --porcelain', ' M app/a.ts'), commit]),
    ).toEqual({ 'app/a.ts': 'committed' });
    const twoFolders = sh('git status --short; cd app; git status --short', ' M a.ts');
    expect(tags([edit('a.ts'), edit('app/a.ts'), twoFolders, commit])).toEqual({
      'a.ts': 'no current change',
      'app/a.ts': 'no current change',
    });
  });

  it('keeps the plain tag when git cut its list short', () => {
    expect(tags([edit('a.ts')], { ...CLEAN, truncated: true })).toEqual({ 'a.ts': 'file' });
  });
});

describe('commits across message pages', () => {
  const page = (...messages: PersistedMessage[][]) =>
    extractSessionFilesFromMessages(messages.flat(), ROOT);
  const committed = (...pages: ReturnType<typeof page>[]) =>
    mergeExtractedSessionFiles(pages, ROOT).files.map((file) => Boolean(file.committed));
  const commit = () => page(sh('git add a.ts && git commit -m x', summary(1)));

  it('reach a file last edited in an earlier page, until it is edited or taken back later', () => {
    expect(committed(page(edit('a.ts')), commit())).toEqual([true]);
    expect(committed(page(edit('a.ts')), commit(), page(edit('a.ts')))).toEqual([false]);
    expect(committed(page(edit('a.ts')), commit(), page(sh('git reset HEAD~1')))).toEqual([false]);
    const merged = mergeExtractedSessionFiles([commit(), page()], ROOT);
    expect(committed(page(edit('a.ts')), merged)).toEqual([true]);
  });
});

describe('splitShellCommands', () => {
  it('keeps quoted text in one word and splits at separators and line ends', () => {
    expect(splitShellCommands(`git add 'a b.ts' c\\ d.ts && git commit -m "x; y\nz"\necho ok`)).toEqual([
      ['git', 'add', 'a b.ts', 'c d.ts'],
      ['git', 'commit', '-m', 'x; y\nz'],
      ['echo', 'ok'],
    ]);
  });
});
