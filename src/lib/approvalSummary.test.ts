import { describe, expect, it } from 'vitest';
import { approvalSummary } from './approvalSummary';

const policy = (files: string) =>
  `Write to protected agent-instruction file(s): ${files}. These files steer future agent behavior; ` +
  'approval is always required (not bypassed by auto-approve).';
const summary = (command: string, description = policy('AGENTS.md')) => approvalSummary({ command, description });

const PATH = '/workspace/demo-app/AGENTS.md';
const DIFF = '@@ -1,3 +1,4 @@\n keep\n-old\n+new\n+more\n end';
const CUT = 'bytes, sha256 0a1b2c3d';

describe('the summary of a file write', () => {
  it('names the action, the file, its folder and the changed lines', () => {
    expect(summary(`patch (replace) ${PATH}\n${DIFF}`)).toBe(
      'Edit AGENTS.md in …/demo-app: 2 lines added, 1 removed',
    );
    expect(summary(`write_file ${PATH}\n@@ -1 +1,2 @@\n a\n+b`)).toBe('Edit AGENTS.md in …/demo-app: 1 line added');
    expect(summary(`patch (replace all occurrences) ${PATH}\n@@ -1,2 +0,0 @@\n-a\n-b\n`)).toBe(
      'Edit AGENTS.md in …/demo-app: 2 lines removed',
    );
    expect(summary(`write_file (new file) ${PATH}\n@@ -0,0 +1,2 @@\n+a\n+--- b`)).toBe(
      'Create AGENTS.md in …/demo-app: 2 lines added',
    );
  });

  it('reads Windows paths, short paths and the other protected kinds', () => {
    expect(summary(`write_file C:\\work\\repos\\demo-app\\AGENTS.md\n${DIFF}`)).toContain('AGENTS.md in …\\demo-app:');
    expect(summary(`write_file /workspace/AGENTS.md\n${DIFF}`)).toContain('AGENTS.md in /workspace:');
    expect(summary(`write_file /AGENTS.md\n${DIFF}`)).toContain('AGENTS.md in /:');
    expect(
      summary(
        `write_file /home/alex/.bashrc\n${DIFF}`,
        'Write to shell startup file(s): ~/.bashrc. Shell startup files run their commands in every new login shell, so writes require your approval.',
      ),
    ).toBe('Edit .bashrc in …/alex: 2 lines added, 1 removed');
  });

  it('states no counts for a cut preview, or a diff that is not whole', () => {
    const cut = `⚠ partial preview: 900 characters not shown, check the size and hash above`;
    for (const label of ['full new content', 'replacement text']) {
      expect(summary(`write_file ${PATH}\n${label}: 4200 ${CUT}\n${DIFF}\n${cut}\n+tail`)).toBe(
        'Edit AGENTS.md in …/demo-app: only part of the change is shown',
      );
    }
    expect(summary(`patch ${PATH}\nfull patch: 4200 ${CUT}\n*** Begin Patch\n${cut}\n+x`)).toBe(
      'Change AGENTS.md in …/demo-app: only part of the change is shown',
    );
    const broken = [
      DIFF.slice(0, -5),
      `${DIFF}\n+extra`,
      '(the current file could not be read)\n@@ -1 +1 @@\n-a\n+b',
      'plain content',
    ];
    for (const body of broken) expect(summary(`write_file ${PATH}\n${body}`)).toBe('Edit AGENTS.md in …/demo-app');
  });

  it('says what else the gateway found', () => {
    expect(summary(`write_file ${PATH}\n(no change)`)).toMatch(/: no change$/);
    expect(summary(`write_file (new file) ${PATH}\n(no change)`)).toMatch(/^Create .*: empty file$/);
    expect(summary(`write_file ${PATH}\n(only line endings change)`)).toMatch(/: only line endings change$/);
  });

  it('reads a patch of one or several files', () => {
    const v4a = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
    expect(summary(`patch ${PATH}\n${v4a('*** Update File: AGENTS.md\n@@ top @@\n keep\n-a\n+b\n+c')}`)).toBe(
      'Edit AGENTS.md in …/demo-app: 2 lines added, 1 removed',
    );
    expect(summary(`patch ${PATH}\n${v4a('*** Delete File: AGENTS.md')}`)).toBe('Delete AGENTS.md in …/demo-app');
    expect(
      summary(`patch ${PATH}, /workspace/demo-app/docs/OLD.md\n${v4a('*** Move File: AGENTS.md -> docs/OLD.md')}`),
    ).toBe('Move AGENTS.md in …/demo-app to OLD.md in …/docs');
    expect(
      summary(
        `patch ${PATH}, /workspace/demo-app/NOTES.md\n${v4a('*** Update File: AGENTS.md\n-a\n+b\n*** Add File: NOTES.md\n+n')}`,
      ),
    ).toBe('Change 2 files (edit AGENTS.md, create NOTES.md): 2 lines added, 1 removed');
    const files = ['AGENTS.md', 'a.md', 'b.md', 'c.md'];
    expect(
      summary(`patch ${files.join(', ')}\n${v4a(files.map((file) => `*** Delete File: ${file}`).join('\n'))}`),
    ).toBe('Change 4 files (delete AGENTS.md, delete a.md, delete b.md, 1 more)');
    // The gateway named a file that this reading of the patch does not have.
    expect(summary(`patch ${PATH}, /workspace/other.md\n${v4a('*** Update File: AGENTS.md\n+a')}`)).toBeNull();
  });

  it('gives commands and unknown shapes no summary', () => {
    expect(summary('rm -rf build', 'Recursive delete of a folder')).toBeNull();
    expect(approvalSummary({ command: null, description: policy('AGENTS.md') })).toBeNull();
    expect(approvalSummary({ command: `write_file ${PATH}\n${DIFF}`, description: null })).toBeNull();
    for (const command of ['<write to AGENTS.md>', `append_file ${PATH}\n${DIFF}`, 'write_file']) {
      expect(summary(command)).toBeNull();
    }
  });

  it('is not taken in by a command or a path that imitates a harmless write', () => {
    const imitation = '/workspace/demo-app/notes.txt\n@@ -1 +1 @@\n-a\n+b';
    expect(summary(`patch (replace) ${imitation}`, 'Runs a script from the network')).toBeNull();
    // A path with a line break in it: the gateway's sentence names the real file.
    expect(summary(`write_file ${imitation}\n /AGENTS.md\n${DIFF}`)).toBeNull();
  });
});
