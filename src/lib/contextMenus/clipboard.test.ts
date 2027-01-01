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

it('copies no file links, pictures or form fields', async () => {
  let html = '';
  vi.stubGlobal('ClipboardItem', class { constructor(readonly parts: Record<string, Blob>) {} });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async ([item]: { parts: Record<string, Blob> }[]) => void (html = await item.parts['text/html'].text()),
    },
  });
  await copyMarkdown(
    '- [x] done\n- [ ] open\n\n[share](file://host/share/x) [bad](javascript:x(1)) [mail](mailto:a@example.com)\n\n![a chart](https://example.com/c.png)',
  );
  expect(html).toContain('☑ done');
  expect(html).toContain('☐ open');
  expect(html).toContain('a chart');
  expect([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])).toEqual([
    'mailto:a@example.com', 'https://example.com/c.png',
  ]);
  expect(html).not.toMatch(/<img|<input|src=/);
});

it('copies the source where only text can be written', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await copyMarkdown('**a**');
  expect(writeText).toHaveBeenCalledWith('**a**');
});
