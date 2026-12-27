import { describe, expect, it } from 'vitest';
import {
  BUBBLE_FULL_WIDTH_BELOW_PROPERTY,
  BUBBLE_FULL_WIDTH_BELOW_REM,
  BUBBLE_MAX_SHARE,
  BUBBLE_MAX_SHARE_PROPERTY,
  BUBBLE_SIDE_ROOM_PROPERTY,
  BUBBLE_SIDE_ROOM_REM,
  assistantBubbleWidth,
  bubbleAreaStyle,
  bubbleClass,
  hasWideContent,
  resolveBubbleMaxWidth,
} from './chatBubbles';
import { CHAT_WIDTH_OPTIONS, resolveChatColumnWidth } from './chatWidth';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}

async function readSource(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
}

describe('bubble width share', () => {
  it('lets each side reach 80 to 85 percent of the chat column', () => {
    expect(BUBBLE_MAX_SHARE).toBeGreaterThanOrEqual(0.8);
    expect(BUBBLE_MAX_SHARE).toBeLessThanOrEqual(0.85);
  });

  it('hands the share and the small-column width to CSS as custom properties', () => {
    expect(bubbleAreaStyle()).toBe(
      `${BUBBLE_MAX_SHARE_PROPERTY}: ${BUBBLE_MAX_SHARE * 100}%; ` +
        `${BUBBLE_FULL_WIDTH_BELOW_PROPERTY}: ${BUBBLE_FULL_WIDTH_BELOW_REM}rem; ` +
        `${BUBBLE_SIDE_ROOM_PROPERTY}: ${BUBBLE_SIDE_ROOM_REM}rem;`,
    );
  });

  it('keeps replies at their width in every mode', () => {
    const widths = CHAT_WIDTH_OPTIONS.map((option) =>
      Math.round(resolveBubbleMaxWidth(resolveChatColumnWidth(option.id, 2000))),
    );
    expect(widths).toEqual([440, 568, 1233, 1443]);
  });

  it('lets both sides use the full width in a very narrow column', () => {
    const floor = BUBBLE_FULL_WIDTH_BELOW_REM * 16;
    for (const column of [floor, 340, 300, 0]) {
      expect(resolveBubbleMaxWidth(column)).toBe(column);
    }
  });

  it('never exceeds the column and changes without a jump on the way down', () => {
    let previous = Number.POSITIVE_INFINITY;
    for (let column = 1200; column >= 0; column -= 4) {
      const bubble = resolveBubbleMaxWidth(column);
      expect(bubble).toBeLessThanOrEqual(column);
      expect(bubble).toBeLessThanOrEqual(previous);
      expect(previous === Number.POSITIVE_INFINITY ? 0 : previous - bubble).toBeLessThanOrEqual(4);
      previous = bubble;
    }
  });

  it('follows the root font size', () => {
    expect(resolveBubbleMaxWidth(500, 20)).toBe(480);
    expect(resolveBubbleMaxWidth(768, 20)).toBe(518);
    expect(resolveBubbleMaxWidth(-10)).toBe(0);
  });

});

describe('bubble classes', () => {
  it('puts each side on its own edge', () => {
    expect(bubbleClass('user')).toBe('iris-bubble iris-bubble-user');
    expect(bubbleClass('assistant')).toBe('iris-bubble iris-bubble-assistant');
    expect(bubbleClass('assistant', 'wide')).toBe(
      'iris-bubble iris-bubble-assistant iris-bubble-wide',
    );
  });
});

describe('wide content detection', () => {
  it('finds fenced code, tables, images and the matching raw HTML', () => {
    expect(hasWideContent('Run this:\n\n```sh\npnpm run test\n```')).toBe(true);
    expect(hasWideContent('~~~\nplain fence\n~~~')).toBe(true);
    expect(hasWideContent('| Mode | Limit |\n|---|---|\n| Narrow | 40rem |')).toBe(true);
    expect(hasWideContent('Mode | Limit\n:-- | --:\nNarrow | 40rem')).toBe(true);
    expect(hasWideContent('Here it is: ![diagram](https://example.com/diagram.png)')).toBe(true);
    expect(hasWideContent('<table><tr><td>cell</td></tr></table>')).toBe(true);
  });

  it('leaves plain text, lists, inline code and rules alone', () => {
    expect(hasWideContent('Done.')).toBe(false);
    expect(hasWideContent('Use `pnpm run check` first.')).toBe(false);
    expect(hasWideContent('- one\n- two\n\n1. three')).toBe(false);
    expect(hasWideContent('Above\n\n---\n\nBelow')).toBe(false);
    expect(hasWideContent('either a | b or c')).toBe(false);
    expect(hasWideContent('')).toBe(false);
    expect(hasWideContent(null)).toBe(false);
  });

  it.each([
    '|---|',
    '---|',
    '|---',
    '---|---',
    '|-|-|',
    '| :--- | :---: | ---: |',
    '  |  ---  |  ---  |  ',
    '\t|---|\t---\t|',
    '| --- --- |',
    '|:-:-:|',
    'Mode | Limit\r\n--- | ---\r\nNarrow | 40rem',
  ])('reads %j as a table', (text) => {
    expect(hasWideContent(text)).toBe(true);
  });

  it.each([
    '|',
    '||',
    '|:|',
    '---',
    '--- ---',
    ':---:',
    '||---|',
    '|---||---|',
    '|--- x',
    '|---|---|x',
    '|-:::-|',
    '|---+---+---|',
  ])('does not read %j as a table', (text) => {
    expect(hasWideContent(text)).toBe(false);
  });

  // Each text almost holds a delimiter row. The sizes are chosen so that a pattern that
  // backtracks takes seconds and fails here, instead of hanging the test run.
  it.each([
    ['dashes', `|${'-'.repeat(28)}x`],
    ['dashes after a first cell', `-|${'-'.repeat(28)}x`],
    ['spaced dashes', `|${'- '.repeat(28)}x`],
    ['dashes and colons', `|${'-:'.repeat(28)}x`],
    ['spaces after a cell', `|-${' '.repeat(40_000)}x`],
    ['blank lines', `|${'\n'.repeat(40_000)}x`],
  ])('answers at once for many %s', (_name, text) => {
    const started = performance.now();
    expect(hasWideContent(text)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('agent bubble width', () => {
  it('shrinks a finished plain-text reply to its content', () => {
    expect(assistantBubbleWidth({ text: 'Done.' })).toBe('fit');
    expect(assistantBubbleWidth({ text: 'A long paragraph. '.repeat(60) })).toBe('fit');
  });

  it('gives code, tables and images the full allowed width', () => {
    expect(assistantBubbleWidth({ text: '```ts\nconst a = 1;\n```' })).toBe('wide');
    expect(assistantBubbleWidth({ text: '|a|b|\n|-|-|\n|1|2|' })).toBe('wide');
    expect(assistantBubbleWidth({ text: 'Done.', hasImages: true })).toBe('wide');
  });

  it('keeps one width for a streaming reply, whatever has arrived so far', () => {
    expect(assistantBubbleWidth({ text: '', streaming: true })).toBe('wide');
    expect(assistantBubbleWidth({ text: 'Do', streaming: true })).toBe('wide');
    expect(assistantBubbleWidth({ text: 'Done.', streaming: true })).toBe('wide');
  });
});

describe('bubble stylesheet contract', () => {
  it('sizes session reply fences against the chat stage and scrolls only the body', async () => {
    const css = await readSource('../app.css');
    const reply = '[data-transcript-scroll] [data-block="reply"]';
    expect(rule(css, '[data-chat-stage]')).toMatch(/container-type:\s*size;/);
    expect(rule(css, '[data-transcript-scroll]')).toMatch(/contain:\s*layout\s+style;/);
    const turn = rule(css, '[data-transcript-scroll] [data-turn]');
    expect(turn).toMatch(/content-visibility:\s*auto;/);
    expect(turn).toMatch(/contain-intrinsic-block-size:\s*auto\s+\d+px;/);
    expect(turn).toMatch(/overflow-clip-margin:\s*\d+px;/);
    const exempt = rule(css, '[data-transcript-scroll] [data-turn]:focus-within');
    expect(exempt).toMatch(/content-visibility:\s*visible;/);
    expect(css).toMatch(/\[data-transcript-scroll\]\s+\[data-turn\]:nth-last-child\(-n\s*\+\s*\d+\)/);
    const block = rule(css, `${reply} .iris-code-block`);
    expect(block).toMatch(/max-height:\s*50cqh;/);
    expect(block).toMatch(/display:\s*flex;/);
    expect(block).toMatch(/flex-direction:\s*column;/);
    expect(rule(css, `${reply} .iris-code-header`)).toMatch(/flex:\s*none;/);
    expect(rule(css, `${reply} .iris-code-block > pre`)).toMatch(/overflow:\s*auto;/);
  });

  it('sizes a bubble to its content, capped by the share of the chat column', async () => {
    const css = await readSource('../app.css');
    const bubble = rule(css, '.iris-bubble');
    expect(bubble).toMatch(/width:\s*fit-content/);
    expect(bubble).toContain('max-width: var(--iris-message-width)');
    const width = /--iris-message-width:[^;]*;/.exec(css)?.[0] ?? '';
    for (const name of [BUBBLE_MAX_SHARE_PROPERTY, BUBBLE_FULL_WIDTH_BELOW_PROPERTY, BUBBLE_SIDE_ROOM_PROPERTY]) {
      expect(width).toContain(`var(${name})`);
    }
    expect(bubble).not.toMatch(/\d(vw|vh|vmin|vmax|svw|lvw|dvw)\b/);
    expect(bubble).not.toMatch(/text-align/);
  });

  it('anchors yours to the right edge and the agent to the left edge', async () => {
    const css = await readSource('../app.css');
    expect(rule(css, '.iris-bubble-user')).toMatch(/margin-left:\s*auto/);
    expect(rule(css, '.iris-bubble-assistant')).toMatch(/margin-right:\s*auto/);
    expect(rule(css, '.iris-bubble-wide')).toMatch(/width:\s*100%/);
  });

  it('gives the message box the width of a long message, in the same column', async () => {
    const css = await readSource('../app.css');
    const box = rule(css, '\n.iris-composer-column');
    expect(box).toContain('width: 100%');
    expect(box).toContain('max-width: var(--iris-message-width)');
    const workspace = await readSource('./components/ChatWorkspace.svelte');
    expect(workspace).toMatch(
      /iris-chat-static-gutter[\s\S]{0,500}<div class="iris-chat-column shrink-0">\s*<div\s+bind:this=\{composerColumnEl\}/,
    );
  });

  it('draws tables in a reply without a box and keeps the box elsewhere', async () => {
    const css = await readSource('../app.css');
    const wrap = rule(css, '.iris-bubble .iris-md .iris-table-wrap');
    expect(wrap).toMatch(/border:\s*0/);
    expect(wrap).toMatch(/background-color:\s*transparent/);
    expect(rule(css, '\n.iris-md .iris-table-wrap')).toMatch(/border:\s*1px/);
    expect(rule(css, '.iris-md .iris-code-block')).toMatch(/background-color:\s*var\(--glass-code-bg\)/);
  });

  it('writes the share in one place only', async () => {
    const css = await readSource('../app.css');
    const area = await readSource('./components/ChatArea.svelte');
    const workspace = await readSource('./components/ChatWorkspace.svelte');
    expect(css).not.toMatch(/--iris-bubble-max-share\s*:/);
    expect(area).toContain('bubbleAreaStyle()');
    // No per-bubble indents or width utilities left beside the shared classes.
    for (const line of workspace.split('\n').filter((l) => l.includes('bubbleClass('))) {
      expect(line).not.toMatch(/\b(ml|mr|mx|w|max-w)-\S+/);
    }
  });
});
