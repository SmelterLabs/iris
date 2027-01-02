// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkChatFile,
  chooseByNameMatch,
  clearChatFileCheckCache,
  demoteFilePill,
  namesSecretPath,
  promoteFilePill,
} from './chatFileCheck';
import type { CheckedFileResult } from './attachmentsIpc';

afterEach(() => {
  clearChatFileCheckCache();
});

describe('chooseByNameMatch', () => {
  it('picks the single shallowest match over deeper backups', () => {
    expect(
      chooseByNameMatch(
        ['.claude/workflow-runs/run-1/backups/current-work.md', '.claude/current-work.md'],
        '/workspace/demo-app',
        'current-work.md',
        '/workspace/demo-app',
      ),
    ).toEqual({ kind: 'single', path: '.claude/current-work.md' });
  });

  it('asks which one when multiple files tie at the shallowest depth', () => {
    expect(
      chooseByNameMatch(
        ['plugins/config.json', 'docs/config.json', 'deep/nested/config.json'],
        '/workspace/demo-app',
        'config.json',
        '/workspace/demo-app',
      ),
    ).toEqual({
      kind: 'multiple',
      paths: ['docs/config.json', 'plugins/config.json', 'deep/nested/config.json'],
    });
  });

  it('treats a file directly beside a nested base document as depth zero', () => {
    expect(
      chooseByNameMatch(
        ['budget.xlsx', 'docs/budget.xlsx'],
        '/workspace/demo-app',
        'budget.xlsx',
        '/workspace/demo-app/docs',
      ),
    ).toEqual({
      kind: 'multiple',
      paths: ['budget.xlsx', 'docs/budget.xlsx'],
    });
  });

  it('skips secret paths such as .env, .ssh and .claude/.credentials.json', () => {
    expect(namesSecretPath('.env')).toBe(true);
    expect(namesSecretPath('.env.local')).toBe(true);
    expect(namesSecretPath('.ssh/id_rsa')).toBe(true);
    expect(namesSecretPath('.claude/.credentials.json')).toBe(true);
    expect(namesSecretPath('.claude/current-work.md')).toBe(false);
    expect(
      chooseByNameMatch(
        ['.claude/.credentials.json', '.ssh/id_rsa'],
        '/workspace/demo-app',
        '.credentials.json',
        '/workspace/demo-app',
      ),
    ).toEqual({ kind: 'none' });
  });
});

describe('checkChatFile batching', () => {
  it('batches concurrent lookups in the same microtask into one call and dedupes paths', async () => {
    const checker = vi.fn<(
      agentId: string,
      root: string | null,
      paths: string[],
    ) => Promise<CheckedFileResult[]>>(async (_agentId, _root, paths) =>
      paths.map((p) => (p === 'current-work.md' ? { status: 'found', path: '.claude/current-work.md' } : { status: 'missing' })),
    );
    const [a, b, c] = await Promise.all([
      checkChatFile('agent-alpha', '/workspace/demo-app', 'current-work.md', checker),
      checkChatFile('agent-alpha', '/workspace/demo-app', 'example.json', checker),
      checkChatFile('agent-alpha', '/workspace/demo-app', 'current-work.md', checker),
    ]);
    expect(checker).toHaveBeenCalledTimes(1);
    expect(checker).toHaveBeenCalledWith('agent-alpha', '/workspace/demo-app', ['current-work.md', 'example.json']);
    expect(a).toEqual({ status: 'found', path: '.claude/current-work.md' });
    expect(b).toEqual({ status: 'missing' });
    expect(c).toEqual(a);
  });
});

describe('pill promotion and demotion', () => {
  it('demotes a pill to neutral code and restores it with a resolved path', () => {
    const host = document.createElement('div');
    host.innerHTML =
      '<span class="iris-artifact-link" data-artifact-path="current-work.md" data-file-icon="markdown" data-by-name="" title="Open current-work.md in Artifacts"><button type="button" aria-label="Open current-work.md in Artifacts"></button><code>current-work.md</code></span>';
    const pill = host.firstElementChild as HTMLElement;

    demoteFilePill(pill, 'missing');
    expect(pill.classList.contains('iris-artifact-link')).toBe(false);
    expect(pill.dataset.artifactPath).toBeUndefined();
    expect(pill.dataset.fileIcon).toBeUndefined();
    expect(pill.getAttribute('title')).toBeNull();
    expect(pill.querySelector('button')).toBeNull();
    expect(pill.querySelector('code')?.textContent).toBe('current-work.md');

    promoteFilePill(pill, '.claude/current-work.md');
    expect(pill.classList.contains('iris-artifact-link')).toBe(true);
    expect(decodeURIComponent(pill.dataset.artifactPath ?? '')).toBe('.claude/current-work.md');
    expect(pill.dataset.byName).toBeUndefined();
    expect(pill.dataset.fileIcon).toBe('markdown');
    expect(pill.getAttribute('title')).toBe('Open .claude/current-work.md in Artifacts');
    expect(pill.querySelector('button')?.getAttribute('aria-label')).toBe('Open .claude/current-work.md in Artifacts');
  });
});
