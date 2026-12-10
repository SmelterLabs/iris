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
  resetArtifacts,
  setArtifactSession,
  type FilePreview,
  type FilePreviewStatus,
} from '../artifacts';
import type { ArtifactLoader } from '../artifactsIpc';
import type { SessionSummary } from '../types';
import ArtifactViewerTab from './ArtifactViewerTab.svelte';

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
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

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function render(load: ArtifactLoader, initial: Partial<{ active: boolean; session: SessionSummary | null }> = {}) {
  const drawDiagrams = vi.fn(async (_root: HTMLElement, _isCurrent: () => boolean) => 0);
  const props = $state({
    active: initial.active ?? true,
    context: { session: initial.session === undefined ? SESSION : initial.session },
    load,
    drawDiagrams,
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
    (candidate) => candidate.textContent?.trim() === label,
  );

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
