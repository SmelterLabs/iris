// @vitest-environment jsdom
/**
 * The Artifacts tab: its empty state, the shelf of open artifacts, how each format is shown,
 * and the state shown for a file that cannot be read.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  failedPreview,
  openInArtifacts,
  registerArtifactRail,
  resetArtifacts,
  setArtifactSession,
  type FilePreview,
  type FilePreviewStatus,
  usesOtherFiles,
} from '../artifacts';
import type { ArtifactFileActions, ArtifactLoader } from '../artifactsIpc';
import type { ProjectFilesOutcome, searchProjectFiles } from '../attachmentsIpc';
import type { RightRailContext } from '../rightRailTabs';
import type { ProjectPins } from '../projectPins';
import type { AgentConfig, ProjectPin, SessionSummary } from '../types';
import ArtifactViewerTab from './ArtifactViewerTab.svelte';

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
  hostId: 'host-local',
  cwd: '/workspace/demo-app',
} as SessionSummary;
const OTHER_SESSION = { ...SESSION, id: 'session-2' } as SessionSummary;
const SESSION_KEY = 'agent-alpha:session-1';

let mounted: Record<string, unknown> | null = null;
let objectUrls: string[] = [];
let revoked: string[] = [];
let clipboard: string[] = [];

function ok(path: string, content: string, patch: Partial<FilePreview> = {}): FilePreview {
  return {
    status: 'ok',
    name: path.split('/').pop() ?? path,
    path,
    size: content.length,
    limit: 2 * 1024 * 1024,
    encoding: 'text',
    content,
    mime: null,
    local: true,
    reason: null,
    ...patch,
  };
}

function binary(path: string, mime: string): FilePreview {
  return ok(path, btoa('bytes'), { encoding: 'base64', mime, size: 5 });
}

function failure(status: Exclude<FilePreviewStatus, 'ok'>, path: string, reason = ''): FilePreview {
  return failedPreview(status, { name: path.split('/').pop() ?? path, path }, reason);
}

/** A loader that answers from a table of paths, and records what it was asked. */
function loader(files: Record<string, FilePreview>) {
  const calls: Array<{ agentId: string; path: string; base: string | null }> = [];
  const load: ArtifactLoader = async (agentId, path, base) => {
    calls.push({ agentId, path, base });
    return files[path] ?? failure('missing', path);
  };
  return { load, calls };
}

/** A project that holds `paths`, and what was looked for in it. */
function finder(paths: string[] = [], status: ProjectFilesOutcome['status'] = 'ok') {
  const search = vi.fn<typeof searchProjectFiles>(async (_agentId, root, query) => ({
    status,
    message: null,
    root,
    entries: paths
      .filter((path) => path.toLowerCase().includes(query))
      .map((path) => ({ path, name: path.split('/').pop()!, kind: 'file' as const, size: 1, hostPath: `${root}/${path}` })),
    truncated: false,
  }));
  return { search };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

/** The actions of the desktop app or of a browser client, and what they were asked to do. */
function fileActions(desktop: boolean, fail?: string) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (fail) throw fail;
    };
  const files: ArtifactFileActions = {
    openInBrowser: desktop ? record('browser') : null,
    reveal: desktop ? record('reveal') : null,
    download: record('download'),
  };
  return { files, calls };
}

interface Initial {
  active: boolean;
  session: SessionSummary | null;
  sessionIsLocal: boolean;
  files: ArtifactFileActions;
  createHtmlUrl?: ((html: string) => Promise<string | null>) | null;
  search: typeof searchProjectFiles;
}

function render(load: ArtifactLoader, initial: Partial<Initial> = {}) {
  const drawDiagrams = vi.fn(async (_root: HTMLElement, _isCurrent: () => boolean) => 0);
  const props = $state({
    active: initial.active ?? true,
    context: {
      session: initial.session === undefined ? SESSION : initial.session,
      sessionIsLocal: initial.sessionIsLocal,
    } as RightRailContext,
    load,
    files: initial.files ?? fileActions(true).files,
    drawDiagrams,
    createHtmlUrl: initial.createHtmlUrl ?? null,
    search: initial.search ?? finder([], 'no_bridge').search,
  });
  mounted = mount(ArtifactViewerTab, { target: document.body, props });
  flushSync();
  return { props, drawDiagrams };
}

const pills = () => Array.from(document.querySelectorAll<HTMLElement>('[data-artifact-pill]'));
const pillNames = () => pills().map((pill) => pill.dataset.artifactPill);
const selectedPill = () => pills().find((pill) => pill.dataset.selected === 'true')?.dataset.artifactPill;
const view = () => document.querySelector<HTMLElement>('[data-artifact-view]');
const errorState = () => document.querySelector<HTMLElement>('[data-artifact-error]');
const button = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent?.trim()) === label,
  );
/** Which of the ways out of the viewer are on screen. */
const offered = () =>
  ['Open in browser', 'Reveal in folder', 'Download'].filter((label) => Boolean(button(label)));

function open(path: string) {
  openInArtifacts({ path });
  flushSync();
}

beforeEach(() => {
  objectUrls = [];
  revoked = [];
  clipboard = [];
  let next = 0;
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:artifact-${(next += 1)}`;
    objectUrls.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void clipboard.push(text) },
  });
  setArtifactSession({ sessionKey: SESSION_KEY, agentId: 'agent-alpha', cwd: '/workspace/demo-app' });
});

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  resetArtifacts();
});

describe('empty state', () => {
  it('says what the tab is for and reads nothing', async () => {
    const { load, calls } = loader({});
    render(load);
    await settle();

    const empty = document.querySelector('[data-artifacts-empty]');
    expect(empty?.textContent).toContain('No artifacts open');
    expect(empty?.textContent).toContain('Click a file path or a file link in the chat');
    expect(document.querySelector('[data-artifact-shelf]')).toBeNull();
    expect(view()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('comes back when the last artifact is closed', async () => {
    const { load } = loader({ 'notes.md': ok('/workspace/demo-app/notes.md', '# Notes') });
    render(load);
    open('notes.md');
    await settle();
    expect(document.querySelector('[data-artifacts-empty]')).toBeNull();

    document.querySelector<HTMLButtonElement>('[aria-label="Close notes.md"]')?.click();
    await settle();
    expect(document.querySelector('[data-artifacts-empty]')).not.toBeNull();
    expect(view()).toBeNull();
  });
});

describe('shelf', () => {
  it('lists the open artifacts, switches on click and closes on x', async () => {
    const { load, calls } = loader({
      'README.md': ok('/workspace/demo-app/README.md', '# Demo'),
      'src/main.rs': ok('/workspace/demo-app/src/main.rs', 'fn main() {}\n'),
    });
    render(load);
    open('README.md');
    open('src/main.rs');
    await settle();

    expect(pillNames()).toEqual(['README.md', 'main.rs']);
    expect(selectedPill()).toBe('main.rs');
    expect(view()?.dataset.artifactView).toBe('source');
    expect(calls.at(-1)).toEqual({ agentId: 'agent-alpha', path: 'src/main.rs', base: '/workspace/demo-app' });

    pills()[0].querySelector<HTMLButtonElement>('.iris-artifact-pill-name')?.click();
    await settle();
    expect(selectedPill()).toBe('README.md');
    expect(view()?.dataset.artifactView).toBe('markdown');
    expect(view()?.querySelector('h1')?.textContent).toBe('Demo');

    document.querySelector<HTMLButtonElement>('[aria-label="Close README.md"]')?.click();
    await settle();
    expect(pillNames()).toEqual(['main.rs']);
    expect(selectedPill()).toBe('main.rs');
    expect(view()?.dataset.artifactView).toBe('source');
  });

  it('shows the shelf of the session on screen', async () => {
    const { load } = loader({ 'README.md': ok('/workspace/demo-app/README.md', '# Demo') });
    const { props } = render(load);
    open('README.md');
    await settle();
    expect(pillNames()).toEqual(['README.md']);

    props.context = { session: OTHER_SESSION };
    await settle();
    expect(pillNames()).toEqual([]);
    expect(document.querySelector('[data-artifacts-empty]')).not.toBeNull();

    props.context = { session: SESSION };
    await settle();
    expect(pillNames()).toEqual(['README.md']);
    expect(view()?.dataset.artifactView).toBe('markdown');
  });

  it('does not read a file while the tab is hidden, nor again when it is shown a second time', async () => {
    const { load, calls } = loader({ 'README.md': ok('/workspace/demo-app/README.md', '# Demo') });
    const { props } = render(load, { active: false });
    open('README.md');
    await settle();
    expect(calls).toHaveLength(0);

    props.active = true;
    await settle();
    expect(calls).toHaveLength(1);

    props.active = false;
    await settle();
    props.active = true;
    await settle();
    expect(calls).toHaveLength(1);

    document.querySelector<HTMLButtonElement>('[data-artifact-reload]')?.click();
    await settle();
    expect(calls).toHaveLength(2);
  });
});

describe('formats', () => {
  it('renders Markdown, asks for its diagrams and opens its relative links beside it', async () => {
    const { load, calls } = loader({
      'docs/guide.md': ok(
        '/workspace/demo-app/docs/guide.md',
        '# Guide\n\nSee [the setup notes](setup.md).\n\n```mermaid\ngraph TD; A-->B;\n```\n',
      ),
      'setup.md': ok('/workspace/demo-app/docs/setup.md', '# Setup'),
    });
    const { drawDiagrams } = render(load);
    open('docs/guide.md');
    await settle();

    expect(view()?.querySelector('h1')?.textContent).toBe('Guide');
    expect(view()?.querySelector('code.language-mermaid')?.textContent).toContain('graph TD');
    expect(drawDiagrams).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-artifact-details]')?.textContent).toContain('Markdown');

    view()?.querySelector<HTMLButtonElement>('[data-artifact-path]')?.click();
    await settle();
    expect(pillNames()).toEqual(['guide.md', 'setup.md']);
    // Relative to the folder of the document it was clicked in.
    expect(calls.at(-1)).toEqual({
      agentId: 'agent-alpha',
      path: 'setup.md',
      base: '/workspace/demo-app/docs',
    });
    expect(view()?.querySelector('h1')?.textContent).toBe('Setup');
  });

  it('shows a web page in a sandboxed frame with a Preview / Source switch', async () => {
    const page = '<!doctype html><title>Demo</title><h1>Hello</h1><script>1</script>';
    const { load } = loader({ 'index.html': ok('/workspace/demo-app/index.html', page) });
    render(load);
    open('index.html');
    await settle();

    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-artifact-view="html"]');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('srcdoc')).toBe(page);
    expect(frame?.hasAttribute('src')).toBe(false);
    expect(button('Preview')?.getAttribute('aria-pressed')).toBe('true');

    button('Source')?.click();
    await settle();
    expect(document.querySelector('iframe')).toBeNull();
    expect(view()?.dataset.artifactView).toBe('source');
    expect(view()?.querySelector('.iris-artifact-source')?.textContent).toContain('<h1>Hello</h1>');

    button('Preview')?.click();
    await settle();
    expect(document.querySelector('iframe[data-artifact-view="html"]')).not.toBeNull();
  });

  it('loads HTML artifacts via isolated local preview URL on desktop and refreshes it on Source to Preview', async () => {
    const page = '<!doctype html><title>Report</title><script>window.__ran = 1;</script>';
    const { load } = loader({ 'report.html': ok('/workspace/demo-app/report.html', page) });
    let seq = 0;
    const createHtmlUrl = vi.fn(async (html: string) => {
      expect(html).toBe(page);
      seq += 1;
      return `http://127.0.0.1:43210/html-preview/tok${seq}`;
    });
    render(load, { createHtmlUrl });
    open('report.html');
    await settle();

    expect(createHtmlUrl).toHaveBeenCalledTimes(1);
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-artifact-view="html"]');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame?.getAttribute('src')).toBe('http://127.0.0.1:43210/html-preview/tok1');
    expect(frame?.hasAttribute('srcdoc')).toBe(false);

    // Switching Source -> Preview registers a fresh URL so an expired/evicted token never 404s.
    button('Source')?.click();
    await settle();
    expect(document.querySelector('iframe[data-artifact-view="html"]')).toBeNull();

    button('Preview')?.click();
    await settle();
    expect(createHtmlUrl).toHaveBeenCalledTimes(2);
    const refreshed = document.querySelector<HTMLIFrameElement>('iframe[data-artifact-view="html"]');
    expect(refreshed?.getAttribute('src')).toBe('http://127.0.0.1:43210/html-preview/tok2');
  });

  it('previews a 25 MB page whole and shortens only its source', async () => {
    const picture = 'Ab+/'.repeat(6 * 1024 * 1024);
    const page = `<!doctype html>\n<h1>Album</h1>\n<img src="data:image/png;base64,${picture}">\n`;
    const { load } = loader({
      'album.html': ok('/workspace/demo-app/album.html', page, { limit: 25 * 1024 * 1024 }),
    });
    render(load);
    open('album.html');
    await settle();
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-artifact-view="html"]');
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('srcdoc') === page).toBe(true);

    button('Source')?.click();
    await settle();
    const source = view()?.querySelector('.iris-artifact-source')?.textContent ?? '';
    expect(source).toContain('<h1>Album</h1>');
    expect(source).toContain('[24.0 MB of embedded data not shown]');
    expect(source.length).toBeLessThan(400);
    expect(document.querySelector('[data-artifact-details]')?.textContent).toContain('shortened');

    // Copy still gives the file, not what is shown of it.
    document.querySelector<HTMLButtonElement>('[data-artifact-copy]')?.click();
    await settle();
    expect(clipboard[0] === page).toBe(true);
  });

  it('shows an image fitted to the pane, with a 100% switch, and frees it when closed', async () => {
    const { load } = loader({ 'logo.svg': binary('/workspace/demo-app/logo.svg', 'image/svg+xml') });
    render(load);
    open('logo.svg');
    await settle();

    const stage = view();
    expect(stage?.dataset.artifactView).toBe('image');
    expect(stage?.dataset.zoom).toBe('fit');
    expect(stage?.querySelector('img')?.getAttribute('src')).toBe(objectUrls[0]);
    expect(button('Fit')?.getAttribute('aria-pressed')).toBe('true');
    // Pictures have no text to copy.
    expect(document.querySelector('[data-artifact-copy]')).toBeNull();

    button('100%')?.click();
    await settle();
    expect(view()?.dataset.zoom).toBe('actual');
    expect(view()?.classList.contains('iris-artifact-stage-actual')).toBe(true);

    document.querySelector<HTMLButtonElement>('[aria-label="Close logo.svg"]')?.click();
    await settle();
    expect(revoked).toEqual([objectUrls[0]]);
  });

  it('embeds a PDF from an object URL', async () => {
    const { load } = loader({ 'report.pdf': binary('/workspace/demo-app/report.pdf', 'application/pdf') });
    render(load);
    open('report.pdf');
    await settle();

    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-artifact-view="pdf"]');
    expect(frame?.getAttribute('src')).toBe(objectUrls[0]);
    expect(frame?.hasAttribute('srcdoc')).toBe(false);
    expect(document.querySelector('[data-artifact-details]')?.textContent).toContain('PDF');
  });

  it.each([
    ['docs/report.pdf#x.svg', 'image/svg+xml'],
    ['docs/report.pdf?x.svg', 'image/svg+xml'],
    // A symlink: the type is that of the file it leads to.
    ['manual.pdf', 'image/svg+xml'],
    ['manual.pdf', 'text/html'],
    ['manual.pdf', null],
  ])('does not frame %s as a PDF when it was read as %s', async (path, mime) => {
    const { load } = loader({ [path]: { ...binary(`/workspace/demo-app/${path}`, ''), mime } });
    render(load);
    open(path);
    await settle();

    expect(document.querySelector('iframe')).toBeNull();
    expect(objectUrls).toEqual([]);
    expect(errorState()?.dataset.artifactError).toBe('unsupported');
    // The file can still be taken out of the viewer.
    expect(offered()).toEqual(['Reveal in folder']);
  });

  it('does not frame a picture on screen when its file is opened again as a PDF', async () => {
    const asPicture = 'file:///workspace/demo-app/report.pdf%23x.svg';
    const asPdf = '/workspace/demo-app/report.pdf#x.svg';
    const { load } = loader({
      [asPicture]: binary(asPdf, 'image/svg+xml'),
      [asPdf]: binary(asPdf, 'image/svg+xml'),
    });
    const { props } = render(load);
    open(asPicture);
    await settle();
    expect(view()?.dataset.artifactView).toBe('image');

    // The two paths are one item. Until it is read again, the picture is what is loaded for it.
    props.active = false;
    await settle();
    open(asPdf);
    await settle();
    expect(pills()).toHaveLength(1);
    expect(document.querySelector('iframe')).toBeNull();

    props.active = true;
    await settle();
    expect(document.querySelector('iframe')).toBeNull();
    expect(errorState()?.dataset.artifactError).toBe('unsupported');
  });

  it('shows code with line numbers, a language badge and a Copy button', async () => {
    const code = 'export const answer = 42;\nconsole.log(answer);\n';
    const { load } = loader({ 'src/app.ts': ok('/workspace/demo-app/src/app.ts', code) });
    render(load);
    open('src/app.ts');
    await settle();

    expect(view()?.dataset.artifactView).toBe('source');
    expect(view()?.querySelector('.iris-artifact-gutter')?.textContent).toBe('1\n2');
    expect(view()?.querySelector('.iris-artifact-source')?.textContent).toBe(code);
    expect(view()?.querySelector('.hljs-keyword')).not.toBeNull();
    expect(document.querySelector('[data-artifact-language]')?.textContent).toBe('TypeScript');
    expect(document.querySelector('[data-artifact-title]')?.getAttribute('title')).toBe(
      '/workspace/demo-app/src/app.ts',
    );

    const copy = document.querySelector<HTMLButtonElement>('[data-artifact-copy]');
    copy?.click();
    await settle();
    expect(clipboard).toEqual([code]);
    expect(copy?.textContent?.trim()).toBe('Copied!');
  });

  it('shows a diff handed over as text without reading a file', async () => {
    const { load, calls } = loader({});
    render(load);
    openInArtifacts({ title: 'src/app.ts', text: '-const a = 1;\n+const a = 2;\n', formatHint: 'diff' });
    await settle();

    expect(calls).toEqual([]);
    expect(pillNames()).toEqual(['src/app.ts']);
    expect(document.querySelector('[data-artifact-language]')?.textContent).toBe('Diff');
    expect(view()?.querySelector('.hljs-addition')?.textContent).toBe('+const a = 2;');
    expect(view()?.querySelector('.hljs-deletion')?.textContent).toBe('-const a = 1;');
    // Nothing on disk to read again.
    expect(document.querySelector('[data-artifact-reload]')).toBeNull();
  });
});

describe('taking a file out of the viewer', () => {
  const PAGE = '/workspace/demo-app/report.html';
  const page = ok(PAGE, '<h1>Report</h1>');
  const base = '/workspace/demo-app';

  it('opens a page of this computer in the browser or its folder, only when clicked', async () => {
    const { load } = loader({ 'report.html': page, 'notes.md': ok('/workspace/demo-app/notes.md', '# Notes') });
    const { files, calls } = fileActions(true);
    render(load, { files });
    open('report.html');
    await settle();
    expect(offered()).toEqual(['Open in browser', 'Reveal in folder']);
    expect(calls).toEqual([]);

    button('Open in browser')?.click();
    await settle();
    button('Reveal in folder')?.click();
    await settle();
    expect(calls).toEqual([
      ['browser', 'agent-alpha', 'report.html', base],
      ['reveal', 'agent-alpha', 'report.html', base, 'host-local'],
    ]);

    // Only a web page is one for the browser.
    open('notes.md');
    await settle();
    expect(offered()).toEqual(['Reveal in folder']);
  });

  it('downloads a file of another computer, and any file in a browser client', async () => {
    const cases = [
      { desktop: true, local: false },
      { desktop: false, local: true },
      { desktop: false, local: false },
    ];
    for (const { desktop, local } of cases) {
      const { load } = loader({ 'report.html': { ...page, local } });
      const { files, calls } = fileActions(desktop);
      render(load, { files, sessionIsLocal: local });
      open('report.html');
      await settle();
      expect(offered()).toEqual(['Download']);
      button('Download')?.click();
      await settle();
      expect(calls).toEqual([['download', 'agent-alpha', 'report.html', base]]);
      unmount(mounted!);
      mounted = null;
    }
  });

  it('gives a file that is too large or has no viewer the same ways out', async () => {
    const tooLarge = { ...failure('too_large', PAGE), local: true };
    for (const desktop of [true, false]) {
      const { load } = loader({ 'report.html': tooLarge });
      const { files, calls } = fileActions(desktop);
      render(load, { files, sessionIsLocal: true });
      open('report.html');
      await settle();
      expect(errorState()?.dataset.artifactError).toBe('too_large');
      expect(offered()).toEqual(desktop ? ['Open in browser', 'Reveal in folder'] : ['Download']);
      // Not opened in the viewer at all, and never asked about.
      open('bundle.zip');
      await settle();
      expect(errorState()?.dataset.artifactError).toBe('unsupported');
      expect(offered()).toEqual(desktop ? ['Reveal in folder'] : ['Download']);
      button(offered()[0])?.click();
      await settle();
      expect(calls).toHaveLength(1);
      unmount(mounted!);
      mounted = null;
    }

    const { load } = loader({});
    render(load, { sessionIsLocal: false });
    open('bundle.zip');
    await settle();
    expect(offered()).toEqual(['Download']);
  });

  it('offers nothing for a file that is refused, missing or not a file', async () => {
    const { load } = loader({ '.env': failure('denied', '/workspace/demo-app/.env') });
    render(load);
    for (const path of ['.env', 'gone.html']) {
      open(path);
      await settle();
      expect(errorState()).not.toBeNull();
      expect(offered()).toEqual([]);
    }
    openInArtifacts({ title: 'app.ts', text: '-a\n+b\n', formatHint: 'diff' });
    await settle();
    expect(view()).not.toBeNull();
    expect(offered()).toEqual([]);
  });

  it('says why an action failed until another file is shown', async () => {
    const { load } = loader({ 'report.html': page, 'notes.md': ok('/workspace/demo-app/notes.md', '# Notes') });
    render(load, fileActions(true, 'Could not open the browser.'));
    open('report.html');
    await settle();
    button('Open in browser')?.click();
    await settle();
    const problem = () => document.querySelector('[data-artifact-action-error]');
    expect(problem()?.textContent?.trim()).toBe('Could not open the browser.');
    expect(view()?.dataset.artifactView).toBe('html');
    expect(button('Open in browser')?.disabled).toBe(false);
    open('notes.md');
    await settle();
    expect(problem()).toBeNull();
  });
});

describe('a file named without its folder', () => {
  it('opens the one file of that name in its place', async () => {
    const { load, calls } = loader({ 'src/lib/tiles.js': ok('/workspace/demo-app/src/lib/tiles.js', 'let a;') });
    const { search } = finder(['src/lib/tiles.js', 'src/lib/tiles.js.map', 'docs/old-tiles.js']);
    render(load, { search });
    open('tiles.js');
    await settle();
    expect(search).toHaveBeenCalledWith('agent-alpha', '/workspace/demo-app', 'tiles.js', undefined, false);
    expect(calls.map((call) => call.path)).toEqual(['tiles.js', 'src/lib/tiles.js']);
    expect(view()?.dataset.artifactView).toBe('source');
    expect(pillNames()).toEqual(['tiles.js']);

    // Clicking the name again leads to the same artifact.
    open('tiles.js');
    await settle();
    expect(pillNames()).toEqual(['tiles.js']);
    expect(view()?.dataset.artifactView).toBe('source');
  });

  it('keeps the answer with the chat it was asked in, and the rail as it is', async () => {
    const { load } = loader({ 'src/tiles.js': ok('/workspace/demo-app/src/tiles.js', 'let a;') });
    let answer = () => {};
    const { search } = finder(['src/tiles.js']);
    const slow: typeof search = vi.fn(async (...args: Parameters<typeof search>) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return search(...args);
    });
    const { props } = render(load, { search: slow });
    open('tiles.js');
    await settle();
    const showRail = vi.fn();
    const release = registerArtifactRail(showRail);
    // Another rail tab and another chat, while the folder is still being searched.
    props.active = false;
    props.context = { ...props.context, session: OTHER_SESSION };
    flushSync();
    answer();
    await settle();
    expect(showRail).not.toHaveBeenCalled();
    expect(pillNames()).toEqual([]);

    props.active = true;
    props.context = { ...props.context, session: SESSION };
    await settle();
    expect(pillNames()).toEqual(['tiles.js']);
    expect(view()?.dataset.artifactView).toBe('source');
    release();
  });

  it('looks in the folder of the chat the name was clicked in, also when another one opens first', async () => {
    const { load } = loader({ 'src/tiles.js': ok('/workspace/demo-app/src/tiles.js', 'let a;') });
    let fail = () => {};
    const slow: ArtifactLoader = async (...args) => {
      if (args[1] === 'tiles.js') await new Promise<void>((resolve) => (fail = resolve));
      return load(...args);
    };
    const { search } = finder(['src/tiles.js']);
    const { props } = render(slow, { search });
    open('tiles.js');
    await settle();
    // Another rail tab and a chat in another folder, before the first read has come back.
    props.active = false;
    props.context = { ...props.context, session: { ...OTHER_SESSION, cwd: '/workspace/other-app' } };
    flushSync();
    fail();
    await settle();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][1]).toBe('/workspace/demo-app');
    expect(pillNames()).toEqual([]);

    props.active = true;
    props.context = { ...props.context, session: SESSION };
    await settle();
    expect(pillNames()).toEqual(['tiles.js']);
    expect(view()?.dataset.artifactView).toBe('source');
  });

  it('asks which one when several files have the name', async () => {
    const { load } = loader({ 'docs/README.md': ok('/workspace/demo-app/docs/README.md', '# Docs') });
    render(load, { search: finder(['docs/README.md', 'plugins/README.md']).search });
    open('README.md');
    await settle();
    expect(errorState()?.textContent).toContain('2 files have this name');
    const choices = [...document.querySelectorAll<HTMLButtonElement>('[data-artifact-found] button')];
    expect(choices.map((choice) => choice.textContent?.trim())).toEqual(['docs/README.md', 'plugins/README.md']);
    choices[0].click();
    await settle();
    expect(view()?.textContent).toContain('Docs');
    expect(pillNames()).toEqual(['README.md']);
  });

  it('says where it looked when there is none, and only that it is missing when it could not look', async () => {
    const { load } = loader({});
    const { props } = render(load, { search: finder([]).search });
    open('gone.md');
    await settle();
    expect(errorState()?.textContent).toContain('No file with this name was found in /workspace/demo-app.');

    props.search = finder([], 'no_bridge').search;
    button('Try again')?.click();
    await settle();
    expect(errorState()?.textContent).toContain('It may have been moved, renamed or deleted.');

    props.search = vi.fn(async () => Promise.reject(new Error('offline')));
    button('Try again')?.click();
    await settle();
    expect(errorState()?.textContent).toContain('It may have been moved, renamed or deleted.');
  });

  it('looks nowhere for a path with a folder, or for a name that is found at once', async () => {
    const { search } = finder(['docs/guide.md']);
    const { load } = loader({ 'README.md': ok('/workspace/demo-app/README.md', '# Demo') });
    render(load, { search });
    open('docs/gone.md');
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('missing');
    open('README.md');
    await settle();
    expect(view()?.textContent).toContain('Demo');
    expect(search).not.toHaveBeenCalled();
  });

  it('finds an Office file, which it then shows in its folder', async () => {
    const { load, calls } = loader({});
    const actions = fileActions(true);
    render(load, { search: finder(['offers/budget.xlsx']).search, files: actions.files });
    open('budget.xlsx');
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('unsupported');
    button('Reveal in folder')?.click();
    await settle();
    expect(actions.calls).toEqual([['reveal', 'agent-alpha', 'offers/budget.xlsx', '/workspace/demo-app', 'host-local']]);
    expect(calls).toEqual([]);
  });

  it('says so when an Office file is nowhere, and does not offer to show it', async () => {
    const { load } = loader({});
    render(load, { search: finder([]).search });
    open('gone.xlsx');
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('missing');
    expect(errorState()?.textContent).toContain('No file with this name was found in /workspace/demo-app.');
    expect(offered()).toEqual([]);
  });

  it('does not say that there is none after a search that stopped early', async () => {
    const { load } = loader({});
    const { search } = finder([]);
    render(load, { search: async (...args) => ({ ...(await search(...args)), truncated: true }) });
    open('gone.md');
    await settle();
    expect(errorState()?.textContent).toContain('It may have been moved, renamed or deleted.');
  });

  it('keeps a file open that the search finds where the name already pointed', async () => {
    const { load } = loader({});
    const { props } = render(load, { search: finder(['docs/budget.xlsx']).search });
    // Named in docs/guide.md, so it is looked for beside that document first.
    openInArtifacts({ path: 'budget.xlsx', base: '/workspace/demo-app/docs' });
    await settle();
    expect(pillNames()).toEqual(['budget.xlsx']);
    expect(errorState()?.dataset.artifactError).toBe('unsupported');

    props.search = finder(['budget.xlsx', 'docs/budget.xlsx']).search;
    openInArtifacts({ path: 'budget.xlsx', base: '/workspace/demo-app/docs' });
    await settle();
    const choice = [...document.querySelectorAll<HTMLButtonElement>('[data-artifact-found] button')].find(
      (candidate) => candidate.textContent?.trim() === 'docs/budget.xlsx',
    );
    expect(choice).toBeDefined();
    choice?.click();
    await settle();
    expect(pillNames()).toEqual(['budget.xlsx']);
    expect(errorState()?.dataset.artifactError).toBe('unsupported');
  });

  it('falls back to dot-folders and opens the single shallowest match directly', async () => {
    const { load } = loader({
      '.claude/current-work.md': ok('/workspace/demo-app/.claude/current-work.md', '# Current Work'),
    });
    const search = vi.fn<typeof searchProjectFiles>(async (_agentId, root, _query, _limit, showHidden) => ({
      status: 'ok',
      message: null,
      root,
      entries: showHidden
        ? [
            {
              path: '.claude/current-work.md',
              name: 'current-work.md',
              kind: 'file',
              size: 14,
              hostPath: `${root}/.claude/current-work.md`,
            },
            {
              path: '.claude/workflow-runs/run-1/backups/current-work.md',
              name: 'current-work.md',
              kind: 'file',
              size: 14,
              hostPath: `${root}/.claude/workflow-runs/run-1/backups/current-work.md`,
            },
          ]
        : [],
      truncated: false,
    }));
    render(load, { search });
    open('current-work.md');
    await settle();
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0][4]).toBe(false);
    expect(search.mock.calls[1][4]).toBe(true);
    expect(view()?.textContent).toContain('Current Work');
    expect(pillNames()).toEqual(['current-work.md']);
  });

  it('opens the shallowest visible file directly instead of asking when deeper copies exist', async () => {
    const { load } = loader({ 'src/config.json': ok('/workspace/demo-app/src/config.json', '{}') });
    render(load, {
      search: finder(['src/config.json', 'packages/a/config.json', 'packages/b/config.json']).search,
    });
    open('config.json');
    await settle();
    expect(view()?.dataset.artifactView).toBe('source');
    expect(pillNames()).toEqual(['config.json']);
  });
});

describe('error states', () => {
  it.each([
    ['missing', 'File not found', true],
    ['too_large', 'File too large to preview', false],
    ['unsupported', 'No preview for this kind of file', false],
    ['denied', 'This file is not opened here', false],
    ['no_bridge', 'This host cannot show files yet', true],
    ['unreachable', 'Host not reachable', true],
  ] as const)('shows the %s state', async (status, title, retry) => {
    const { load } = loader({ 'notes.md': failure(status, '/workspace/demo-app/notes.md') });
    render(load);
    open('notes.md');
    await settle();

    const state = errorState();
    expect(state?.dataset.artifactError).toBe(status);
    expect(state?.getAttribute('role')).toBe('alert');
    expect(state?.querySelector('h2')?.textContent).toBe(title);
    expect(state?.textContent).toContain('/workspace/demo-app/notes.md');
    expect(Boolean(button('Try again'))).toBe(retry);
    expect(view()).toBeNull();
    // The pill stays, so the file can be tried again or closed.
    expect(pillNames()).toEqual(['notes.md']);
  });

  it('gives the size and limit of a file that is too large', async () => {
    const big: FilePreview = {
      ...failure('too_large', '/workspace/demo-app/data.json'),
      size: 5 * 1024 * 1024,
      limit: 2 * 1024 * 1024,
    };
    const { load } = loader({ 'data.json': big });
    render(load);
    open('data.json');
    await settle();
    expect(errorState()?.textContent).toContain('This file is 5.0 MB. A preview reads up to 2.0 MB.');
  });

  it('explains a remote host without the plugin', async () => {
    const { load } = loader({ 'notes.md': failure('no_bridge', '/workspace/demo-app/notes.md') });
    render(load);
    open('notes.md');
    await settle();
    expect(errorState()?.textContent).toContain('iris-gateway-bridge plugin');
  });

  it('does not ask the backend for a format it cannot draw', async () => {
    const { load, calls } = loader({});
    render(load);
    open('bundle.zip');
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('unsupported');
    expect(calls).toEqual([]);
  });

  it('reads the file again on Try again, and closes from the error state', async () => {
    const files: Record<string, FilePreview> = {
      'notes.md': failure('missing', '/workspace/demo-app/notes.md'),
    };
    const { load, calls } = loader(files);
    render(load);
    open('notes.md');
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('missing');

    files['notes.md'] = ok('/workspace/demo-app/notes.md', '# Back');
    button('Try again')?.click();
    await settle();
    expect(calls).toHaveLength(2);
    expect(errorState()).toBeNull();
    expect(view()?.querySelector('h1')?.textContent).toBe('Back');

    files['notes.md'] = failure('denied', '/workspace/demo-app/notes.md');
    document.querySelector<HTMLButtonElement>('[data-artifact-reload]')?.click();
    await settle();
    button('Close')?.click();
    await settle();
    expect(pillNames()).toEqual([]);
    expect(document.querySelector('[data-artifacts-empty]')).not.toBeNull();
  });

  it('reports a loader that throws as an error instead of loading forever', async () => {
    const load: ArtifactLoader = async () => {
      throw new Error('gateway went away');
    };
    render(load);
    open('notes.md');
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('error');
    expect(document.querySelector('[data-artifact-loading]')).toBeNull();
  });
});

describe('Pin', () => {
  const agents = [{ id: 'agent-alpha', hostId: 'host-local', name: 'Alpha' }] as AgentConfig[];
  const pinButton = () => document.querySelector<HTMLButtonElement>('[data-artifact-pin]');

  function renderWithPins(files: Record<string, FilePreview>, fail?: string) {
    let all: ProjectPin[] = [];
    const { props } = render(loader(files).load);
    const show = () => {
      props.context = { ...props.context, projectPins: {
        project: { name: 'Demo App', path: '/workspace/demo-app' },
        pins: all,
        agents,
        onChange: async (update) => {
          if (fail) throw fail;
          all = update(all);
          show();
        },
      } satisfies ProjectPins };
    };
    show();
    return { props, pins: () => all };
  }

  it('pins the file on screen to the project, in every chat there, and takes it back', async () => {
    const { props, pins } = renderWithPins({ 'docs/brief.md': ok('/workspace/demo-app/docs/brief.md', '# Brief') });
    open('docs/brief.md');
    await settle();
    expect(pinButton()?.textContent?.trim()).toBe('Pin');
    expect(pinButton()?.getAttribute('aria-pressed')).toBe('false');
    pinButton()!.click();
    await settle();
    expect(pins()).toMatchObject([
      { projectPath: '/workspace/demo-app', path: '/workspace/demo-app/docs/brief.md', agentId: 'agent-alpha', agentName: 'Alpha' },
    ]);
    expect(pinButton()?.getAttribute('aria-pressed')).toBe('true');

    props.context = { ...props.context, session: OTHER_SESSION };
    openInArtifacts({ path: '/workspace/demo-app/docs/brief.md', sessionKey: 'agent-alpha:session-2' });
    await settle();
    expect(pinButton()?.textContent?.trim()).toBe('Pinned');
    pinButton()!.click();
    await settle();
    expect(pins()).toEqual([]);
  });

  it('can still be taken back when the file is gone, but a missing file is not pinned', async () => {
    const files = { 'brief.md': ok('/workspace/demo-app/brief.md', '# Brief') } as Record<string, FilePreview>;
    const { pins } = renderWithPins(files);
    open('brief.md');
    await settle();
    pinButton()!.click();
    await settle();
    delete files['brief.md'];
    button('Reload')!.click();
    await settle();
    expect(errorState()?.dataset.artifactError).toBe('missing');
    pinButton()!.click();
    await settle();
    expect(pins()).toEqual([]);
    expect(pinButton()).toBeNull();
  });

  it('is not offered for a change or without a project, and says when it could not be saved', async () => {
    const { props } = renderWithPins({ 'brief.md': ok('/workspace/demo-app/brief.md', '# Brief') }, 'The disk is full.');
    open('brief.md');
    await settle();
    pinButton()!.click();
    await settle();
    expect(document.querySelector('[data-artifact-action-error]')?.textContent).toContain(
      'The pin could not be saved. The disk is full.',
    );
    expect(pinButton()?.getAttribute('aria-pressed')).toBe('false');
    openInArtifacts({ title: 'app.ts (diff)', text: '@@ -1 +1 @@\n-a\n+b\n', formatHint: 'diff' });
    await settle();
    expect(pinButton()).toBeNull();
    open('brief.md');
    props.context = { ...props.context, projectPins: null };
    await settle();
    expect(pinButton()).toBeNull();
  });
});

describe('usesOtherFiles', () => {
  it('is true only for files beside the page', () => {
    expect(usesOtherFiles('<link rel="stylesheet" href="style.css">')).toBe(true);
    expect(usesOtherFiles('<a href="/about.html">About</a>')).toBe(true);
    expect(usesOtherFiles('<a href="#top">x</a><img src="data:image/png;base64,AA"><script src="https://example.com/a.js"></script>')).toBe(false);
    expect(usesOtherFiles('<style>h1{}</style><p>Alone</p>')).toBe(false);
  });
});
