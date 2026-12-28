// @vitest-environment jsdom
/**
 * Progressive preview windowing in ArtifactViewerTab: small-file bypass, block-safe large
 * Markdown with reference-link preservation, line-paginated large source code, scroll-to-load,
 * Ctrl/Cmd+F / F3 / beforeprint / comment flushes, and full-file Copy/Download.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import {
  activeArtifact,
  artifacts,
  failedPreview,
  openInArtifacts,
  resetArtifacts,
  setArtifactSession,
  shelfFor,
  type FilePreview,
} from '../artifacts';
import type { ArtifactFileActions, ArtifactLoader } from '../artifactsIpc';
import { contentVersion } from '../fileComments';
import { commentsFor, resetComments, saveComment, startComment } from '../fileCommentStore.svelte';
import type { RightRailContext } from '../rightRailTabs';
import type { SessionSummary } from '../types';
import ArtifactViewerTab from './ArtifactViewerTab.svelte';

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  hostId: 'host-local',
  cwd: '/workspace/demo-app',
} as SessionSummary;
const SESSION_KEY = 'agent-alpha:session-1';

let mounted: Record<string, unknown> | null = null;
let clipboard: string[] = [];

function ok(path: string, content: string): FilePreview {
  return {
    status: 'ok',
    name: path.split('/').pop() ?? path,
    path,
    size: content.length,
    limit: 2 * 1024 * 1024,
    encoding: 'text',
    content,
    mime: null,
    local: false,
    reason: null,
  };
}

function makeMarkdown(sections: number, withTailRef = false): string {
  const parts = ['# Big Document\n\n'];
  if (withTailRef) {
    parts.push('Read the [tail specification][tail-spec] first.\n\n');
  }
  for (let i = 0; i < sections; i += 1) {
    parts.push(
      `## Section ${i}\n\nDetails for **item ${i}** with \`code_${i}\` and [link](https://example.test/${i}).\n\n`,
    );
  }
  if (withTailRef) {
    parts.push('[tail-spec]: https://example.test/tail-spec "Tail Spec"\n');
  }
  return parts.join('');
}

function makeTs(lines: number): string {
  return Array.from({ length: lines }, (_, i) => `export const value${i} = compute(${i}); // line ${i + 1}\n`).join('');
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function mountViewer(files: Record<string, FilePreview>, active = true) {
  const downloadCalls: unknown[][] = [];
  const load: ArtifactLoader = async (_agentId, path) =>
    files[path] ?? failedPreview('missing', { name: path, path }, '');
  const fileActions: ArtifactFileActions = {
    openInBrowser: null,
    reveal: null,
    download: async (...args) => void downloadCalls.push(args),
  };
  const props = $state({
    active,
    context: {
      session: SESSION,
      sessionIsLocal: false,
      insertIntoComposer: () => {},
    } as RightRailContext,
    load,
    files: fileActions,
    drawDiagrams: async () => 0,
  });
  mounted = mount(ArtifactViewerTab, { target: document.body, props });
  flushSync();
  return { props, downloadCalls };
}

beforeEach(() => {
  clipboard = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void clipboard.push(text) },
  });
  setArtifactSession({ sessionKey: SESSION_KEY, agentId: 'agent-alpha', cwd: SESSION.cwd });
});

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  resetArtifacts();
  resetComments();
});

describe('small-file bypass', () => {
  it('renders typical Markdown (<=64 KB) and source (<=500 lines) whole without progressive controls', async () => {
    const smallMd = makeMarkdown(120); // ~14 KB
    const smallTs = makeTs(150);
    mountViewer({
      'small.md': ok('/workspace/demo-app/small.md', smallMd),
      'small.ts': ok('/workspace/demo-app/small.ts', smallTs),
    });

    openInArtifacts({ path: 'small.md' });
    await settle();
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();
    expect(document.querySelectorAll('.iris-artifact-doc h2')).toHaveLength(120);

    openInArtifacts({ path: 'small.ts' });
    await settle();
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();
    expect(document.querySelector('.iris-artifact-gutter')?.textContent?.split('\n')).toHaveLength(150);
    expect(document.querySelector('.iris-artifact-source')?.textContent).toBe(smallTs);
  });
});

describe('progressive Markdown preview', () => {
  it('renders a bounded initial slice with preserved tail reference links, loads more on click/scroll, and copies full text', async () => {
    const bigMd = makeMarkdown(2400, true); // ~230 KB
    const { downloadCalls } = mountViewer({
      'guide.md': ok('/workspace/demo-app/guide.md', bigMd),
    });

    openInArtifacts({ path: 'guide.md' });
    await settle();

    // Count-based win invariant: initial DOM renders only the first chunk, not all 2,400 sections.
    const initialHeadings = document.querySelectorAll('.iris-artifact-doc h2').length;
    expect(initialHeadings).toBeGreaterThan(50);
    expect(initialHeadings).toBeLessThan(500);
    expect(document.querySelector('[data-artifact-more-bar]')).not.toBeNull();

    // Reference-style link defined at the very end of the 230 KB file resolves in chunk 0.
    const tailLink = document.querySelector<HTMLAnchorElement>('.iris-artifact-doc a[href="https://example.test/tail-spec"]');
    expect(tailLink).not.toBeNull();
    expect(tailLink?.textContent).toBe('tail specification');
    expect(tailLink?.getAttribute('title')).toBe('Tail Spec');

    // Copy and Download still use the full original file, never the truncated slice.
    document.querySelector<HTMLButtonElement>('[data-artifact-copy]')!.click();
    await settle();
    expect(clipboard).toEqual([bigMd]);
    document.querySelector<HTMLButtonElement>('button[aria-label="Download"]')!.click();
    await settle();
    expect(downloadCalls).toHaveLength(1);

    // Clicking Show more appends additional sections while keeping existing heading nodes in place.
    const firstHeading = document.querySelector('.iris-artifact-doc h2');
    document.querySelector<HTMLButtonElement>('[data-artifact-load-more]')!.click();
    await settle();
    const afterClickHeadings = document.querySelectorAll('.iris-artifact-doc h2').length;
    expect(afterClickHeadings).toBeGreaterThan(initialHeadings);
    expect(afterClickHeadings).toBeLessThan(2400);
    expect(document.querySelector('.iris-artifact-doc h2')).toBe(firstHeading);

    // Scrolling near the bottom automatically appends another chunk.
    const scroller = document.querySelector<HTMLElement>('[data-artifact-view="markdown"]')!;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 4000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 });
    scroller.scrollTop = 3000;
    scroller.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 30));
    await settle();
    const afterScrollHeadings = document.querySelectorAll('.iris-artifact-doc h2').length;
    expect(afterScrollHeadings).toBeGreaterThan(afterClickHeadings);
    expect(afterScrollHeadings).toBeLessThan(2400);

    // Show entire file renders every remaining section and removes the progressive footer.
    document.querySelector<HTMLButtonElement>('[data-artifact-show-all]')!.click();
    await settle();
    expect(document.querySelectorAll('.iris-artifact-doc h2')).toHaveLength(2400);
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();
  });

  it('flushes synchronously on Ctrl+F, F3, and beforeprint only while active', async () => {
    const bigMd = makeMarkdown(1000);
    const { props } = mountViewer({ 'big.md': ok('/workspace/demo-app/big.md', bigMd) }, true);
    openInArtifacts({ path: 'big.md' });
    await settle();
    const initial = document.querySelectorAll('.iris-artifact-doc h2').length;
    expect(initial).toBeLessThan(500);

    // Inactive tab ignores Ctrl+F.
    props.active = false;
    flushSync();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    expect(document.querySelectorAll('.iris-artifact-doc h2').length).toBe(initial);

    // Active tab flushes synchronously on Ctrl+F before the handler returns.
    props.active = true;
    flushSync();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    expect(document.querySelectorAll('.iris-artifact-doc h2')).toHaveLength(1000);
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();

    // Reload resets progressive state; beforeprint flushes synchronously.
    document.querySelector<HTMLButtonElement>('[data-artifact-reload]')!.click();
    await settle();
    expect(document.querySelectorAll('.iris-artifact-doc h2').length).toBeLessThan(500);
    window.dispatchEvent(new Event('beforeprint'));
    expect(document.querySelectorAll('.iris-artifact-doc h2')).toHaveLength(1000);
  });

  it('bypasses progressive slicing when an active comment targets text beyond the initial slice', async () => {
    const bigMd = makeMarkdown(1000);
    mountViewer({ 'commented.md': ok('/workspace/demo-app/commented.md', bigMd) });
    openInArtifacts({ path: 'commented.md' });
    await settle();
    const itemId = activeArtifact(shelfFor(get(artifacts), SESSION_KEY))!.id;
    expect(document.querySelector('[data-artifact-more-bar]')).not.toBeNull();

    const commentId = startComment(
      SESSION_KEY,
      itemId,
      { kind: 'text', quote: 'Section 950', start: 70000, before: '', after: '' },
      contentVersion(bigMd),
    );
    const stored = commentsFor(SESSION_KEY, itemId).find((c) => c.id === commentId)!;
    saveComment(stored, 'Fix this later section');
    await settle();
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();
    expect(document.querySelectorAll('.iris-artifact-doc h2')).toHaveLength(1000);
    expect(document.querySelector('[data-comments-missing]')?.textContent?.trim() ?? '').toBe('');
    expect(document.querySelector('.iris-artifact-doc mark')?.textContent).toBe('Section 950');
  });
});

describe('progressive source code preview', () => {
  it('renders first 400 lines with exact gutter continuity, loads more cleanly, and copies full file', async () => {
    const code = makeTs(1500);
    mountViewer({ 'big.ts': ok('/workspace/demo-app/big.ts', code) });
    openInArtifacts({ path: 'big.ts' });
    await settle();

    // Count-based win invariant: initial render shows 400 lines instead of 1,500.
    const gutterLines = () => (document.querySelector('.iris-artifact-gutter')?.textContent ?? '').split('\n');
    expect(gutterLines()).toHaveLength(400);
    expect(gutterLines()[0]).toBe('1');
    expect(gutterLines()[399]).toBe('400');
    expect(document.querySelector('.iris-artifact-source .hljs-keyword')).not.toBeNull();
    expect(document.querySelector('[data-artifact-more-status]')?.textContent).toContain('400');
    expect(document.querySelector('[data-artifact-more-status]')?.textContent).toContain('1,500');

    // Copy still copies all 1,500 lines before expansion.
    document.querySelector<HTMLButtonElement>('[data-artifact-copy]')!.click();
    await settle();
    expect(clipboard).toEqual([code]);

    // Show next 400 lines extends gutter to 800 and keeps exact text.
    document.querySelector<HTMLButtonElement>('[data-artifact-load-more]')!.click();
    await settle();
    expect(gutterLines()).toHaveLength(800);
    expect(gutterLines()[400]).toBe('401');
    expect(gutterLines()[799]).toBe('800');
    expect(document.querySelector('.iris-artifact-source')?.textContent).toBe(makeTs(800));

    // F3 flushes synchronously to all 1,500 lines with byte-for-byte text fidelity.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true }));
    expect(gutterLines()).toHaveLength(1500);
    expect(gutterLines()[1499]).toBe('1500');
    expect(document.querySelector('.iris-artifact-source')?.textContent).toBe(code);
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();
  });

  it('bypasses progressive source slicing when a comment targets a line past the initial 400 lines', async () => {
    const code = makeTs(1200);
    mountViewer({ 'commented.ts': ok('/workspace/demo-app/commented.ts', code) });
    openInArtifacts({ path: 'commented.ts' });
    await settle();
    const itemId = activeArtifact(shelfFor(get(artifacts), SESSION_KEY))!.id;
    expect(document.querySelector('[data-artifact-more-bar]')).not.toBeNull();

    const quote = 'value1100 = compute(1100)';
    const commentId = startComment(
      SESSION_KEY,
      itemId,
      { kind: 'text', quote, start: code.indexOf(quote), before: '', after: '' },
      contentVersion(code),
    );
    const stored = commentsFor(SESSION_KEY, itemId).find((c) => c.id === commentId)!;
    saveComment(stored, 'Check line 1101');
    await settle();
    expect(document.querySelector('[data-artifact-more-bar]')).toBeNull();
    expect(document.querySelector('.iris-artifact-source')?.textContent).toContain('value1199 = compute(1199)');
    expect(document.querySelector('.iris-artifact-gutter')?.textContent).toContain('1200');
    expect(document.querySelector('[data-comments-missing]')?.textContent?.trim() ?? '').toBe('');
    const marked = Array.from(document.querySelectorAll('.iris-artifact-source mark'))
      .map((m) => m.textContent)
      .join('');
    expect(marked).toBe(quote);
  });
});
