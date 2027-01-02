import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_SESSION_LIMIT,
  ARTIFACT_SHELF_LIMIT,
  EMPTY_SHELF,
  activeArtifact,
  artifactDetails,
  artifactDirname,
  artifactIdentityPath,
  artifactItemFor,
  artifactLinkTarget,
  artifactPathFromCode,
  artifactSessionKey,
  artifacts,
  cleanArtifactTarget,
  closeArtifact,
  describePreviewProblem,
  detectArtifactFormat,
  failedPreview,
  isArtifactPreviewable,
  openInArtifacts,
  registerArtifactRail,
  resetArtifacts,
  selectArtifact,
  setArtifactSession,
  shelfClose,
  shelfFor,
  shelfOpen,
  shelfSelect,
  type ArtifactItem,
  type ArtifactShelf,
  type ArtifactsState,
  type FilePreview,
} from './artifacts';

afterEach(() => resetArtifacts());

function file(path: string, agentId = 'agent-alpha'): ArtifactItem {
  const item = artifactItemFor({ path, agentId });
  if (!item) throw new Error(`no item for ${path}`);
  return item;
}

function current(): ArtifactsState {
  let value: ArtifactsState = { shelves: {} };
  artifacts.subscribe((next) => (value = next))();
  return value;
}

describe('format detection', () => {
  it.each([
    ['/workspace/demo-app/README.md', 'markdown', 'markdown', 'Markdown'],
    ['notes.MARKDOWN', 'markdown', 'markdown', 'Markdown'],
    ['/workspace/demo-app/index.html', 'html', 'xml', 'HTML'],
    ['page.htm', 'html', 'xml', 'HTML'],
    ['logo.svg', 'image', 'text', 'SVG'],
    ['shot.PNG', 'image', 'text', 'PNG'],
    ['photo.jpg', 'image', 'text', 'JPEG'],
    ['photo.webp', 'image', 'text', 'WebP'],
    ['loop.gif', 'image', 'text', 'GIF'],
    ['C:\\workspace\\demo-app\\report.pdf', 'pdf', 'text', 'PDF'],
    ['src/main.ts', 'code', 'typescript', 'TypeScript'],
    ['src/lib.rs', 'code', 'rust', 'Rust'],
    ['tools/run.py', 'code', 'python', 'Python'],
    ['package.json', 'code', 'json', 'JSON'],
    ['Cargo.toml', 'code', 'ini', 'TOML'],
    ['changes.diff', 'code', 'diff', 'Diff'],
    ['fix.patch', 'code', 'diff', 'Diff'],
    ['Dockerfile', 'code', 'dockerfile', 'Dockerfile'],
    ['notes.txt', 'code', 'text', 'Text'],
  ])('%s is shown as %s', (path, kind, language, label) => {
    expect(detectArtifactFormat(path)).toEqual({ kind, language, label, known: true });
    expect(isArtifactPreviewable(path)).toBe(true);
  });

  it('tries a file with an unknown extension as plain text', () => {
    expect(detectArtifactFormat('data.xyz')).toEqual({
      kind: 'code',
      language: 'text',
      label: 'XYZ',
      known: false,
    });
    expect(detectArtifactFormat('NOTES').label).toBe('Text');
    expect(isArtifactPreviewable('data.xyz')).toBe(false);
  });

  it('knows the binary formats it cannot draw', () => {
    for (const path of ['bundle.zip', 'setup.exe', 'slides.pptx', 'clip.mp4', 'font.woff2']) {
      expect(detectArtifactFormat(path).kind).toBe('unsupported');
      expect(isArtifactPreviewable(path)).toBe(false);
    }
  });

  it('reads the format from the file name, not from a folder or a query', () => {
    expect(detectArtifactFormat('/workspace/site.html/notes.md').kind).toBe('markdown');
    expect(detectArtifactFormat('file:///workspace/demo%20app/guide.md').kind).toBe('markdown');
    expect(detectArtifactFormat('.gitignore').label).toBe('Git ignore');
  });
});

describe('paths in a chat reply', () => {
  it('drops line references and refuses anything that is not a file path', () => {
    expect(cleanArtifactTarget(' src/app.ts:12:3 ')).toBe('src/app.ts');
    expect(cleanArtifactTarget('app.ts:12')).toBe('app.ts');
    expect(cleanArtifactTarget('docs/guide.md#L10-L20')).toBe('docs/guide.md');
    expect(cleanArtifactTarget('C:\\workspace\\demo-app\\main.rs:7')).toBe(
      'C:\\workspace\\demo-app\\main.rs',
    );
    expect(cleanArtifactTarget('docs/my%20guide.md')).toBe('docs/my guide.md');
    expect(cleanArtifactTarget('file:///workspace/demo%20app/a.md')).toBe(
      'file:///workspace/demo%20app/a.md',
    );
    for (const refused of [
      '',
      '#install',
      'https://example.com/guide.md',
      'mailto:someone@example.com',
      'javascript:void(0)',
      '//example.com/guide.md',
      'data:text/html,hello',
      null,
      undefined,
    ]) {
      expect(cleanArtifactTarget(refused)).toBeNull();
    }
  });

  it('turns a link to a file into an artifact link and leaves other links alone', () => {
    expect(artifactLinkTarget('/workspace/demo-app/README.md')).toBe('/workspace/demo-app/README.md');
    expect(artifactLinkTarget('docs/guide.md')).toBe('docs/guide.md');
    expect(artifactLinkTarget('~/notes/plan.md')).toBe('~/notes/plan.md');
    expect(artifactLinkTarget('report.pdf')).toBe('report.pdf');
    expect(artifactLinkTarget('https://example.com/README.md')).toBeNull();
    expect(artifactLinkTarget('/workspace/demo-app')).toBeNull();
    expect(artifactLinkTarget('/workspace/demo-app/bundle.zip')).toBeNull();
    expect(artifactLinkTarget('docs/guide')).toBeNull();
  });

  it('links inline code only when it reads like a path', () => {
    expect(artifactPathFromCode('src/lib/artifacts.ts')).toBe('src/lib/artifacts.ts');
    expect(artifactPathFromCode('src\\lib\\main.rs:42')).toBe('src\\lib\\main.rs');
    expect(artifactPathFromCode('/workspace/demo-app/Cargo.toml')).toBe('/workspace/demo-app/Cargo.toml');
    expect(artifactPathFromCode('C:\\workspace\\demo-app\\notes.md')).toBe(
      'C:\\workspace\\demo-app\\notes.md',
    );
    // A name alone is enough when it can only be a file's.
    for (const name of ['config.json', 'tiles.js', 'AGENTS.md', 'agent.log', 'Dockerfile', '.gitignore', 'budget.xlsx', 'lib.rs:42', 'install.sh', 'logo@2x.png', '[slug].tsx']) {
      expect(artifactPathFromCode(name), name).toBe(name.replace(':42', ''));
    }
    expect(artifactPathFromCode('offers/letter.docx')).toBe('offers/letter.docx');
    for (const notAPath of [
      'console.log',
      'response.json',
      'this.lock',
      'Node.js',
      'docs.rs',
      'bun.sh',
      'C:main.ts',
      '&mu.lock',
      '!ok.go',
      'readme',
      'license',
      'bundle.zip',
      '-x.ts',
      'npm run build',
      'a/b',
      'src/**/*.ts',
      'foo(bar)/x.ts',
      'https://example.com/a.ts',
      '--out=dist/app.js',
      'x'.repeat(401) + '/a.ts',
      '',
    ]) {
      expect(artifactPathFromCode(notAPath), notAPath).toBeNull();
    }
  });

  it('finds the folder a document is in', () => {
    expect(artifactDirname('/workspace/demo-app/docs/guide.md')).toBe('/workspace/demo-app/docs');
    expect(artifactDirname('C:\\workspace\\demo-app\\notes.md')).toBe('C:\\workspace\\demo-app');
    expect(artifactDirname('C:\\notes.md')).toBe('C:\\');
    expect(artifactDirname('/notes.md')).toBe('/');
    expect(artifactDirname('notes.md')).toBeNull();
  });
});

describe('shelf', () => {
  it('adds an artifact at the end and shows it', () => {
    const one = shelfOpen(EMPTY_SHELF, file('/workspace/demo-app/a.md'));
    const two = shelfOpen(one, file('/workspace/demo-app/b.ts'));
    expect(two.items.map((item) => item.name)).toEqual(['a.md', 'b.ts']);
    expect(activeArtifact(two)?.name).toBe('b.ts');
    expect(EMPTY_SHELF.items).toEqual([]);
  });

  it('shows an artifact that is already open instead of adding it twice', () => {
    let shelf = shelfOpen(EMPTY_SHELF, file('/workspace/demo-app/a.md'));
    shelf = shelfOpen(shelf, file('/workspace/demo-app/b.ts'));
    shelf = shelfOpen(shelf, file('/workspace/demo-app/a.md'));
    expect(shelf.items.map((item) => item.name)).toEqual(['a.md', 'b.ts']);
    expect(shelf.activeId).toBe(file('/workspace/demo-app/a.md').id);
  });

  it('keeps the same file of two agents, and of two base folders, apart', () => {
    let shelf = shelfOpen(EMPTY_SHELF, file('/workspace/demo-app/a.md', 'agent-alpha'));
    shelf = shelfOpen(shelf, file('/workspace/demo-app/a.md', 'agent-beta'));
    expect(shelf.items).toHaveLength(2);

    const inOne = artifactItemFor({ path: 'a.md', agentId: 'agent-alpha', base: '/workspace/one' });
    const inTwo = artifactItemFor({ path: 'a.md', agentId: 'agent-alpha', base: '/workspace/two' });
    expect(inOne?.id).not.toBe(inTwo?.id);
  });

  it('treats two ways of writing the same file as one artifact', () => {
    expect(artifactIdentityPath('docs/../README.md', '/workspace/demo-app')).toBe('/workspace/demo-app/README.md');
    expect(artifactIdentityPath('./src//app.ts', '/workspace/demo-app/')).toBe('/workspace/demo-app/src/app.ts');
    expect(artifactIdentityPath('C:\\Workspace\\Demo-App\\notes.md', null)).toBe('c:/workspace/demo-app/notes.md');
    expect(artifactIdentityPath('..\\notes.md', 'C:/Workspace/demo-app/docs')).toBe('c:/workspace/demo-app/notes.md');
    expect(artifactIdentityPath('file:///C:/workspace/demo%20app/a.md', null)).toBe('c:/workspace/demo app/a.md');
    expect(artifactIdentityPath('file:///workspace/demo-app/a.md', null)).toBe('/workspace/demo-app/a.md');
    expect(artifactIdentityPath('/workspace/../../a.md', null)).toBe('/a.md');
    expect(artifactIdentityPath('../a.md', null)).toBe('../a.md');
    // Case matters on a POSIX path.
    expect(artifactIdentityPath('/workspace/README.md', null)).not.toBe(artifactIdentityPath('/workspace/readme.md', null));

    const absolute = artifactItemFor({ path: '/workspace/demo-app/README.md', agentId: 'agent-alpha' });
    const relative = artifactItemFor({ path: '../README.md', agentId: 'agent-alpha', base: '/workspace/demo-app/docs' });
    if (!absolute || !relative) throw new Error('no item');
    const shelf = shelfOpen(shelfOpen(EMPTY_SHELF, absolute), relative);
    expect(shelf.items).toHaveLength(1);
    expect(shelf.activeId).toBe(absolute.id);
  });

  it('drops the oldest artifact past the limit', () => {
    let shelf: ArtifactShelf = EMPTY_SHELF;
    for (let i = 0; i < ARTIFACT_SHELF_LIMIT + 2; i += 1) {
      shelf = shelfOpen(shelf, file(`/workspace/demo-app/file-${i}.md`));
    }
    expect(shelf.items).toHaveLength(ARTIFACT_SHELF_LIMIT);
    expect(shelf.items[0].name).toBe('file-2.md');
    expect(activeArtifact(shelf)?.name).toBe(`file-${ARTIFACT_SHELF_LIMIT + 1}.md`);
  });

  it('switches only to an artifact that is on the shelf', () => {
    const a = file('/workspace/demo-app/a.md');
    const shelf = shelfOpen(shelfOpen(EMPTY_SHELF, a), file('/workspace/demo-app/b.ts'));
    expect(shelfSelect(shelf, a.id).activeId).toBe(a.id);
    expect(shelfSelect(shelf, 'nothing')).toBe(shelf);
    expect(shelfSelect(shelf, shelf.activeId ?? '')).toBe(shelf);
  });

  it('closing the shown artifact shows its neighbour', () => {
    const [a, b, c] = ['a.md', 'b.ts', 'c.rs'].map((name) => file(`/workspace/demo-app/${name}`));
    let shelf = shelfOpen(shelfOpen(shelfOpen(EMPTY_SHELF, a), b), c);

    // The last one: the one before it takes over.
    expect(shelfClose(shelf, c.id).activeId).toBe(b.id);
    // One in the middle: the one after it takes over.
    shelf = shelfSelect(shelf, b.id);
    expect(shelfClose(shelf, b.id).activeId).toBe(c.id);
    // One that is not shown: the shown one stays.
    expect(shelfClose(shelf, a.id).activeId).toBe(b.id);
    expect(shelfClose(shelf, 'nothing')).toBe(shelf);

    const empty = shelfClose(shelfOpen(EMPTY_SHELF, a), a.id);
    expect(empty).toEqual({ items: [], activeId: null });
  });
});

describe('openInArtifacts', () => {
  it('puts a file on the shelf of the session on screen and opens the rail', () => {
    const open = vi.fn();
    registerArtifactRail(open);
    setArtifactSession({
      sessionKey: 'agent-alpha:session-1',
      agentId: 'agent-alpha',
      cwd: '/workspace/demo-app',
    });

    expect(openInArtifacts({ path: 'docs/guide.md:12' })).toBe(true);
    const shelf = shelfFor(current(), 'agent-alpha:session-1');
    expect(shelf.items).toHaveLength(1);
    expect(shelf.items[0]).toMatchObject({
      name: 'guide.md',
      path: 'docs/guide.md',
      agentId: 'agent-alpha',
      base: '/workspace/demo-app',
      text: null,
    });
    expect(shelf.items[0].format.kind).toBe('markdown');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('keeps one shelf per session', () => {
    setArtifactSession({ sessionKey: 'agent-alpha:session-1', agentId: 'agent-alpha', cwd: null });
    openInArtifacts({ path: '/workspace/demo-app/a.md' });
    setArtifactSession({ sessionKey: 'agent-alpha:session-2', agentId: 'agent-alpha', cwd: null });
    openInArtifacts({ path: '/workspace/demo-app/b.md' });
    openInArtifacts({ path: '/workspace/demo-app/c.md', sessionKey: 'agent-alpha:session-1' });

    const state = current();
    expect(shelfFor(state, 'agent-alpha:session-1').items.map((item) => item.name)).toEqual([
      'a.md',
      'c.md',
    ]);
    expect(shelfFor(state, 'agent-alpha:session-2').items.map((item) => item.name)).toEqual(['b.md']);
    expect(shelfFor(state, 'agent-alpha:session-3')).toBe(EMPTY_SHELF);
    expect(artifactSessionKey({ id: 'session-1', agentId: 'agent-alpha' })).toBe(
      'agent-alpha:session-1',
    );
    expect(artifactSessionKey(null)).toBe('');
  });

  it('refuses a file with no agent to read it through, and an empty path', () => {
    const open = vi.fn();
    registerArtifactRail(open);
    expect(openInArtifacts({ path: '/workspace/demo-app/a.md' })).toBe(false);
    expect(openInArtifacts({ path: '   ', agentId: 'agent-alpha' })).toBe(false);
    expect(openInArtifacts({ path: 'https://example.com/a.md', agentId: 'agent-alpha' })).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(current().shelves).toEqual({});
  });

  it('shows text the caller already has, and replaces it when opened again', () => {
    setArtifactSession({ sessionKey: 'agent-alpha:session-1', agentId: 'agent-alpha', cwd: null });
    expect(openInArtifacts({ title: 'src/main.rs', text: '-old\n+new\n', formatHint: 'diff' })).toBe(true);
    expect(openInArtifacts({ title: 'src/main.rs', text: '-older\n+newer\n', formatHint: 'diff' })).toBe(true);

    const shelf = shelfFor(current(), 'agent-alpha:session-1');
    expect(shelf.items).toHaveLength(1);
    expect(shelf.items[0]).toMatchObject({ name: 'src/main.rs', text: '-older\n+newer\n', agentId: '' });
    expect(shelf.items[0].format).toMatchObject({ kind: 'code', language: 'diff' });

    // Text is never drawn as an image, whatever its title looks like.
    openInArtifacts({ title: 'logo.png', text: 'not a picture' });
    expect(activeArtifact(shelfFor(current(), 'agent-alpha:session-1'))?.format.kind).toBe('code');
    expect(openInArtifacts({ title: '  ', text: 'x' })).toBe(false);
  });

  it('switches and closes through the store, and forgets an emptied shelf', () => {
    const seen: number[] = [];
    const stop = artifacts.subscribe((value) => seen.push(Object.keys(value.shelves).length));
    setArtifactSession({ sessionKey: 'key', agentId: 'agent-alpha', cwd: null });
    openInArtifacts({ path: '/workspace/demo-app/a.md' });
    openInArtifacts({ path: '/workspace/demo-app/b.md' });
    const [a, b] = shelfFor(current(), 'key').items;

    selectArtifact('key', a.id);
    expect(shelfFor(current(), 'key').activeId).toBe(a.id);
    closeArtifact('key', a.id);
    expect(shelfFor(current(), 'key').activeId).toBe(b.id);
    closeArtifact('key', b.id);
    expect(current().shelves).toEqual({});
    stop();
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(0);
  });

  it('keeps a bounded number of session shelves', () => {
    for (let i = 0; i < ARTIFACT_SESSION_LIMIT + 5; i += 1) {
      setArtifactSession({ sessionKey: `session-${i}`, agentId: 'agent-alpha', cwd: null });
      openInArtifacts({ path: `/workspace/demo-app/file-${i}.md` });
    }
    const keys = Object.keys(current().shelves);
    expect(keys).toHaveLength(ARTIFACT_SESSION_LIMIT);
    expect(keys).not.toContain('session-0');
    expect(keys).toContain(`session-${ARTIFACT_SESSION_LIMIT + 4}`);
  });

  it('stops opening the rail once its registration is taken back', () => {
    const open = vi.fn();
    const unregister = registerArtifactRail(open);
    unregister();
    expect(openInArtifacts({ path: '/workspace/demo-app/a.md', agentId: 'agent-alpha' })).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('error states', () => {
  const item = { name: 'report.pdf', path: '/workspace/demo-app/report.pdf' };
  const preview = (patch: Partial<FilePreview>): FilePreview => ({
    ...failedPreview('error', item, ''),
    ...patch,
  });

  it('says what happened for each kind of failure', () => {
    expect(describePreviewProblem(preview({ status: 'missing' }))).toMatchObject({
      title: 'File not found',
      retry: true,
    });
    expect(describePreviewProblem(preview({ status: 'unsupported' }))).toMatchObject({
      title: 'No preview for this kind of file',
      retry: false,
    });
    expect(describePreviewProblem(preview({ status: 'denied' })).retry).toBe(false);
    expect(describePreviewProblem(preview({ status: 'invalid' })).title).toBe(
      'This path cannot be opened',
    );
    expect(describePreviewProblem(preview({ status: 'unreachable' }))).toMatchObject({
      title: 'Host not reachable',
      retry: true,
    });
    expect(describePreviewProblem(preview({ status: 'error' })).title).toBe('Could not read this file');
  });

  it('gives the size and the limit of a file that is too large', () => {
    const problem = describePreviewProblem(
      preview({ status: 'too_large', size: 40 * 1024 * 1024, limit: 25 * 1024 * 1024 }),
    );
    expect(problem.title).toBe('File too large to preview');
    expect(problem.detail).toBe('This file is 40.0 MB. A preview reads up to 25.0 MB.');
    expect(problem.retry).toBe(false);
    expect(
      describePreviewProblem(preview({ status: 'too_large', limit: 2 * 1024 * 1024 })).detail,
    ).toBe('This file is larger than the 2.0 MB a preview reads.');
  });

  it('explains a remote host without the plugin, and prefers the backend wording', () => {
    const fallback = describePreviewProblem(preview({ status: 'no_bridge' }));
    expect(fallback.title).toBe('This host cannot show files yet');
    expect(fallback.detail).toContain('iris-gateway-bridge');
    expect(fallback.retry).toBe(true);
    expect(
      describePreviewProblem(preview({ status: 'missing', reason: 'Gone from the host.' })).detail,
    ).toBe('Gone from the host.');
  });

  it('builds the details line from the format and the size', () => {
    const doc = file('/workspace/demo-app/README.md');
    expect(artifactDetails(doc, null)).toBe('Markdown');
    expect(artifactDetails(doc, preview({ status: 'ok', size: 2048 }))).toBe('Markdown · 2.0 KB');
    const text = artifactItemFor({ title: 'changes.diff', text: '+a' });
    expect(text && artifactDetails(text, null)).toBe('Diff');
  });
});
