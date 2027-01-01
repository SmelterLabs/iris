// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { copyMarkdown } from './clipboard';

afterEach(() => vi.unstubAllGlobals());

it('copies a reply formatted for mail and as its source for plain text', async () => {
  let written: Record<string, Blob> = {};
  vi.stubGlobal('ClipboardItem', class { constructor(readonly parts: Record<string, Blob>) {} });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { write: async ([item]: { parts: Record<string, Blob> }[]) => void (written = item.parts) },
  });
  const source = '**Dec 24** to [Dec 26](https://example.com)\n\n```js\nlet a = 1;\n```';
  await copyMarkdown(source);
  expect(await written['text/plain'].text()).toBe(source);
  const html = await written['text/html'].text();
  expect(html).toContain('<strong>Dec 24</strong>');
  expect(html).toContain('<a href="https://example.com">Dec 26</a>');
  expect(html).toContain('let a = 1;</pre>');
  expect(html).not.toMatch(/class=|<button|Copy/);
});

it('copies the source where only text can be written', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await copyMarkdown('**a**');
  expect(writeText).toHaveBeenCalledWith('**a**');
});
