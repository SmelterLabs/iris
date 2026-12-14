import { describe, expect, it } from 'vitest';
import {
  CHAT_MAX_WIDTH_PROPERTY,
  CHAT_WIDTH_OPTIONS,
  DEFAULT_CHAT_WIDTH,
  chatAreaStyle,
  chatWidthMaxWidth,
  nextChatWidth,
  parseChatWidth,
  resolveChatColumnWidth,
} from './chatWidth';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}

async function readSource(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function remValue(maxWidth: string): number {
  const match = /^(\d+(?:\.\d+)?)rem$/.exec(maxWidth);
  if (!match) throw new Error(`not a rem length: ${maxWidth}`);
  return Number(match[1]);
}

describe('chat width modes', () => {
  it('offers narrow, comfortable, wide and full, in that order', () => {
    expect(CHAT_WIDTH_OPTIONS.map((o) => o.id)).toEqual(['narrow', 'comfortable', 'wide', 'full']);
    expect(CHAT_WIDTH_OPTIONS.map((o) => o.label)).toEqual([
      'Narrow',
      'Comfortable',
      'Wide',
      'Full',
    ]);
  });

  it('defaults to comfortable, which keeps the previous 48rem column', () => {
    expect(DEFAULT_CHAT_WIDTH).toBe('comfortable');
    expect(chatWidthMaxWidth('comfortable')).toBe('48rem');
  });

  it('increases the column limit at each step up to Full', () => {
    const narrow = remValue(chatWidthMaxWidth('narrow'));
    const comfortable = remValue(chatWidthMaxWidth('comfortable'));
    const wide = remValue(chatWidthMaxWidth('wide'));
    expect(narrow).toBeLessThan(comfortable);
    expect(comfortable).toBeLessThan(wide);
    expect(wide).toBeLessThan(remValue(chatWidthMaxWidth('full')));
  });

  it('never sizes the column from the window', () => {
    for (const option of CHAT_WIDTH_OPTIONS) {
      expect(option.maxWidth).not.toMatch(/\d(vw|vh|vmin|vmax|svw|lvw|dvw)\b/);
    }
  });

  it('builds the inline style for the chat area root', () => {
    expect(chatAreaStyle('wide')).toBe(`${CHAT_MAX_WIDTH_PROPERTY}: 94rem;`);
    expect(chatAreaStyle('full')).toBe('--iris-chat-max-width: 110rem;');
  });

  it('parses stored values and falls back to the default for anything else', () => {
    expect(parseChatWidth('narrow')).toBe('narrow');
    expect(parseChatWidth('full')).toBe('full');
    expect(parseChatWidth(undefined)).toBe('comfortable');
    expect(parseChatWidth(null)).toBe('comfortable');
    expect(parseChatWidth('huge')).toBe('comfortable');
    expect(parseChatWidth(48)).toBe('comfortable');
  });

  it('cycles through every mode and wraps around', () => {
    expect(nextChatWidth('narrow')).toBe('comfortable');
    expect(nextChatWidth('comfortable')).toBe('wide');
    expect(nextChatWidth('wide')).toBe('full');
    expect(nextChatWidth('full')).toBe('narrow');
  });
});

describe('chat column width inside the chat area', () => {
  const modes = CHAT_WIDTH_OPTIONS.map((o) => o.id);

  it('leaves room for margins in every mode in a roomy chat area', () => {
    expect(resolveChatColumnWidth('narrow', 2000)).toBe(640);
    expect(resolveChatColumnWidth('comfortable', 2000)).toBe(768);
    expect(resolveChatColumnWidth('wide', 2000)).toBe(1504);
    expect(resolveChatColumnWidth('full', 2000)).toBe(1760);
  });

  it('squeezes with the chat area once it is narrower than the limit', () => {
    expect(resolveChatColumnWidth('full', 1150)).toBe(1150);
    expect(resolveChatColumnWidth('wide', 900)).toBe(900);
    expect(resolveChatColumnWidth('comfortable', 900)).toBe(768);
    expect(resolveChatColumnWidth('comfortable', 700)).toBe(700);
    expect(resolveChatColumnWidth('narrow', 700)).toBe(640);
  });

  it('makes all four modes converge to the available width in a small chat area', () => {
    for (const available of [600, 420, 280, 0]) {
      expect(new Set(modes.map((mode) => resolveChatColumnWidth(mode, available)))).toEqual(
        new Set([available]),
      );
    }
  });

  it('never exceeds the available width and never goes negative', () => {
    for (const mode of modes) {
      for (const available of [-50, 0, 333.5, 800, 2400]) {
        const width = resolveChatColumnWidth(mode, available);
        expect(width).toBeGreaterThanOrEqual(0);
        expect(width).toBeLessThanOrEqual(Math.max(0, available));
      }
    }
  });

  it('follows the root font size', () => {
    expect(resolveChatColumnWidth('comfortable', 2000, 20)).toBe(960);
  });
});

describe('chat width stylesheet contract', () => {
  it('has one column class that reads the custom property with the default as fallback', async () => {
    const css = await readSource('../app.css');
    const column = /\.iris-chat-column\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(column).toContain(
      `max-width: var(${CHAT_MAX_WIDTH_PROPERTY}, ${chatWidthMaxWidth(DEFAULT_CHAT_WIDTH)})`,
    );
    expect(column).toContain('width: 100%');
    expect(column).toContain('margin-inline: auto');
  });

  it('lets the chat area shrink inside its parent and uses no viewport units', async () => {
    const css = await readSource('../app.css');
    const area = /\.iris-chat-area\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(area).toContain('min-width: 0');
    const chatRules = css.match(/\.iris-chat-[a-z-]+\s*\{[^}]*\}/g) ?? [];
    expect(chatRules.length).toBeGreaterThanOrEqual(3);
    for (const rule of chatRules) {
      expect(rule).not.toMatch(/\d(vw|vh|vmin|vmax)\b/);
    }
    expect(css).not.toMatch(/@media[^{]*width[^{]*\{[^}]*\.iris-chat-/);
  });

  it('keeps the hardcoded column width out of the chat workspace', async () => {
    const workspace = await readSource('./components/ChatWorkspace.svelte');
    expect(workspace).not.toContain('max-w-3xl');
    expect(workspace).toContain('iris-chat-column');
  });
});
