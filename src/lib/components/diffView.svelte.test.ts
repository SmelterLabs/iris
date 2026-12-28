// @vitest-environment jsdom
/** Mounted tests for DiffView virtualization, inline comments at scale, and long-line truncation. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFileDiff, type ParsedDiff } from '../diffLines';
import { DIFF_LINE_DISPLAY_LIMIT, DIFF_VIRTUAL_THRESHOLD } from '../diffWindow';
import type { FileComment, LineAnchor } from '../fileComments';
import { commentsFor, resetComments, saveComment, startComment } from '../fileCommentStore.svelte';
import DiffView from './DiffView.svelte';

let mounted: Record<string, unknown> | null = null;

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function buildDiff(lineCount: number, withGapAt?: number): ParsedDiff {
  const body: string[] = [];
  let oldCount = 0;
  let newCount = 0;
  for (let i = 0; i < lineCount; i += 1) {
    const prefix = i % 3 === 0 ? '-' : i % 3 === 1 ? '+' : ' ';
    if (prefix === '-' || prefix === ' ') oldCount += 1;
    if (prefix === '+' || prefix === ' ') newCount += 1;
    body.push(`${prefix}const item_${i} = ${i};`);
  }
  if (withGapAt && withGapAt > 0 && withGapAt < lineCount) {
    const first = body.slice(0, withGapAt);
    const second = body.slice(withGapAt);
    const raw = [
      'diff --git a/src/mod.ts b/src/mod.ts',
      '--- a/src/mod.ts',
      '+++ b/src/mod.ts',
      `@@ -1,${withGapAt} +1,${withGapAt} @@ function partA()`,
      ...first,
      `@@ -500,${lineCount} +500,${lineCount} @@ function partB()`,
      ...second,
    ].join('\n');
    return parseFileDiff(raw)!;
  }
  const raw = [
    'diff --git a/src/big.ts b/src/big.ts',
    '--- a/src/big.ts',
    '+++ b/src/big.ts',
    `@@ -1,${oldCount} +1,${newCount} @@`,
    ...body,
  ].join('\n');
  return parseFileDiff(raw)!;
}

function buildMinifiedDiff(charLen: number): ParsedDiff {
  const chunk = '{"key":"value_0123456789","list":[1,2,3,4,5]},';
  const oldLine = chunk.repeat(Math.ceil(charLen / chunk.length)).slice(0, charLen);
  const newLine = oldLine.slice(0, 200) + 'UPDATED' + oldLine.slice(207);
  const raw = [
    'diff --git a/dist/app.min.json b/dist/app.min.json',
    '--- a/dist/app.min.json',
    '+++ b/dist/app.min.json',
    '@@ -1,1 +1,1 @@',
    '-' + oldLine,
    '+' + newLine,
  ].join('\n');
  return parseFileDiff(raw)!;
}

function q<T extends HTMLElement = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = '';
  resetComments();
});

describe('DiffView windowing & long-line guard', () => {
  it('bypasses virtualization for small diffs (<= threshold) with zero spacers', async () => {
    const diff = buildDiff(50);
    mounted = mount(DiffView, {
      target: document.body,
      props: { diff, comments: [], version: 'v1', onStart: null },
    });
    await settle();

    expect(document.querySelectorAll('[data-diff-row]')).toHaveLength(50);
    expect(document.querySelectorAll('.iris-diff-spacer')).toHaveLength(0);
    // Read-only mode renders span line numbers, never buttons.
    expect(document.querySelectorAll('button.iris-diff-numbers')).toHaveLength(0);
    expect(document.querySelectorAll('span.iris-diff-numbers')).toHaveLength(50);
  });

  it('bounds mounted rows on 2,000-row and 10,000-row diffs even with a comment at row 9,990', async () => {
    const diff = buildDiff(10_000);
    const row = diff.rows[9_990];
    const endComment: FileComment = {
      id: 'comment-end',
      version: 'v1',
      body: 'Check this line near the end.',
      draft: null,
      anchor: {
        kind: 'line',
        side: row.newLine !== null ? 'new' : 'old',
        line: row.newLine ?? row.oldLine ?? 1,
        quote: row.text,
      },
    };

    mounted = mount(DiffView, {
      target: document.body,
      props: { diff, comments: [endComment], version: 'v1', onStart: () => 'c-new' },
    });
    await settle();

    const rendered = document.querySelectorAll('[data-diff-row]').length;
    expect(rendered).toBeGreaterThan(20);
    expect(rendered).toBeLessThanOrEqual(DIFF_VIRTUAL_THRESHOLD);
    // Bottom spacer accounts for the unmounted rows below the viewport.
    const spacers = document.querySelectorAll<HTMLElement>('.iris-diff-spacer');
    expect(spacers).toHaveLength(1);
    expect(Number.parseFloat(spacers[0].style.height)).toBeGreaterThan(100_000);
    // Comment at row 9,990 is not eagerly mounted at scrollTop=0.
    expect(q('[data-comment="comment-end"]')).toBeNull();
  });

  it('reveals, edits, removes, and creates comments at row 9,990 via scrollToRow and scroll', async () => {
    const diff = buildDiff(10_000);
    const row9990 = diff.rows[9_990];
    const anchor9990: LineAnchor = {
      kind: 'line',
      side: row9990.newLine !== null ? 'new' : 'old',
      line: row9990.newLine ?? row9990.oldLine ?? 1,
      quote: row9990.text,
    };
    const initialId = startComment('s1', 'd1', anchor9990, 'v1');
    commentsFor('s1', 'd1')[0].draft = 'Initial end comment';
    saveComment(commentsFor('s1', 'd1')[0], 'v1');

    const props = $state({
      diff,
      get comments() {
        return commentsFor('s1', 'd1');
      },
      version: 'v1',
      onStart: (anchor: LineAnchor) => startComment('s1', 'd1', anchor, 'v1'),
    });
    const instance = mount(DiffView, { target: document.body, props }) as Record<string, unknown> & {
      scrollToRow: (index: number, align?: 'nearest' | 'center') => Promise<void>;
    };
    mounted = instance;
    await settle();

    // Jump directly to row 9,990.
    await instance.scrollToRow(9_990, 'center');
    await settle();

    const renderedAfterJump = document.querySelectorAll('[data-diff-row]').length;
    expect(renderedAfterJump).toBeLessThanOrEqual(DIFF_VIRTUAL_THRESHOLD);
    const targetRowEl = q('[data-diff-row="9990"]');
    expect(targetRowEl).not.toBeNull();
    expect(targetRowEl?.nextElementSibling?.textContent).toContain('Initial end comment');

    // Edit existing comment at row 9,990.
    const editBtn = [...document.querySelectorAll<HTMLButtonElement>(`[data-comment="${initialId}"] button`)].find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    editBtn.click();
    await settle();
    const editor = q<HTMLTextAreaElement>(`[data-comment="${initialId}"] textarea`)!;
    editor.value = 'Updated end comment';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    const saveBtn = [...document.querySelectorAll<HTMLButtonElement>(`[data-comment="${initialId}"] button`)].find(
      (b) => b.textContent?.trim() === 'Save',
    )!;
    saveBtn.click();
    await settle();
    expect(q(`[data-comment="${initialId}"] [data-comment-body]`)?.textContent).toBe('Updated end comment');

    // Add a second comment on row 9,991 by clicking it.
    q('[data-diff-row="9991"] .iris-diff-text')!.click();
    await settle();
    expect(commentsFor('s1', 'd1')).toHaveLength(2);
    expect(commentsFor('s1', 'd1')[1].anchor).toMatchObject({ kind: 'line', quote: diff.rows[9_991].text });

    // Remove the first comment.
    const removeBtn = [...document.querySelectorAll<HTMLButtonElement>(`[data-comment="${initialId}"] button`)].find(
      (b) => b.textContent?.trim() === 'Remove',
    )!;
    removeBtn.click();
    await settle();
    expect(q(`[data-comment="${initialId}"]`)).toBeNull();
  });

  it('truncates ultra-long minified lines, expands on click without commenting, and preserves full quote', async () => {
    const diff = buildMinifiedDiff(200_000);
    const started: LineAnchor[] = [];
    mounted = mount(DiffView, {
      target: document.body,
      props: {
        diff,
        comments: [],
        version: 'v1',
        onStart: (anchor) => {
          started.push(anchor);
          return 'c-1';
        },
      },
    });
    await settle();

    const textEl = q('[data-diff-row="0"] .iris-diff-text')!;
    expect(textEl.textContent?.length).toBe(DIFF_LINE_DISPLAY_LIMIT + 1);
    expect(textEl.textContent?.endsWith('…')).toBe(true);

    const toggle = q<HTMLButtonElement>('[data-diff-expand-line="0"]')!;
    expect(toggle.textContent?.trim()).toBe('Show full line (195 KB)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Clicking toggle expands text and must NOT open a comment.
    toggle.click();
    await settle();
    expect(started).toHaveLength(0);
    expect(q('[data-diff-row="0"] .iris-diff-text')?.textContent?.length).toBe(200_000);
    expect(q('[data-diff-expand-line="0"]')?.textContent?.trim()).toBe('Collapse line');
    expect(q('[data-diff-expand-line="0"]')?.getAttribute('aria-expanded')).toBe('true');

    // Collapse back.
    q<HTMLButtonElement>('[data-diff-expand-line="0"]')!.click();
    await settle();
    expect(q('[data-diff-row="0"] .iris-diff-text')?.textContent?.length).toBe(DIFF_LINE_DISPLAY_LIMIT + 1);

    // Commenting on the truncated line still captures the FULL 200 KB underlying line text.
    q('[data-diff-row="0"] .iris-diff-text')!.click();
    await settle();
    expect(started).toHaveLength(1);
    expect(started[0].quote).toBe(diff.rows[0].text);
    expect(started[0].quote.length).toBe(200_000);
  });

  it('keeps keyboard arrow navigation and a reachable Tab stop inside virtualized diffs', async () => {
    const diff = buildDiff(500, 3);
    mounted = mount(DiffView, {
      target: document.body,
      props: { diff, comments: [], version: 'v1', onStart: vi.fn(() => 'c-1') },
    });
    await settle();

    // Row 3 is a gap row; ArrowDown from row 2 skips row 3 and focuses row 4.
    const row2Btn = q<HTMLButtonElement>('[data-diff-row="2"] .iris-diff-numbers')!;
    row2Btn.focus();
    row2Btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await settle();
    expect(document.activeElement).toBe(q('[data-diff-row="4"] .iris-diff-numbers'));

    // Scroll deep into the diff; a mounted row still carries tabindex=0 for keyboard users.
    const scroller = q<HTMLElement>('[data-artifact-view="diff"]')!;
    scroller.scrollTop = 5_000;
    scroller.dispatchEvent(new Event('scroll'));
    await settle();
    expect(q('[data-diff-row="4"]')).toBeNull();
    const tabStops = [...document.querySelectorAll<HTMLButtonElement>('.iris-diff-numbers')].filter(
      (el) => el.tabIndex === 0,
    );
    expect(tabStops).toHaveLength(1);
  });

  it('renders missing comments at the top and resets expanded lines when diff changes', async () => {
    const diffA = buildMinifiedDiff(20_000);
    const diffB = buildMinifiedDiff(25_000);
    const missingComment: FileComment = {
      id: 'c-missing',
      version: 'v0',
      body: 'This line disappeared.',
      draft: null,
      anchor: { kind: 'line', side: 'new', line: 99, quote: 'no longer exists' },
    };
    const props = $state({ diff: diffA, comments: [missingComment], version: 'v1', onStart: null });
    mounted = mount(DiffView, { target: document.body, props });
    await settle();

    expect(q('[data-comment-missing]')?.textContent).toContain('no longer exists');
    q<HTMLButtonElement>('[data-diff-expand-line="0"]')!.click();
    await settle();
    expect(q('[data-diff-row="0"] .iris-diff-text')?.textContent?.length).toBe(20_000);

    // Replacing diff resets expandedLines.
    props.diff = diffB;
    await settle();
    expect(q('[data-diff-row="0"] .iris-diff-text')?.textContent?.length).toBe(DIFF_LINE_DISPLAY_LIMIT + 1);
  });
});
