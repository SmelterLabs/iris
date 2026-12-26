// @vitest-environment jsdom
/** A reply drawn piece by piece while it is written looks as if it were rendered whole. */
import { describe, expect, it } from 'vitest';
import { joinPieces, renderMarkdown, ReplyStream } from './markdown';

const REPLIES: Record<string, string> = {
  'headings, prose and rules':
    '# One\n\nFirst *line*\nsecond line  \nthird\n\nSetext\n===\n\nAlso\nsetext\n---\n\n***\n\nEnd with `src/app.ts` and https://example.com/a.\n',
  'tight, nested and loose lists':
    '- a\n- b\n  - c\n    - d\n  - e\n\n- loose now\n\n  second paragraph\n\nBetween\n\n1. one\n2. two\n\n   ```js\n   let x = 1;\n   ```\n\n3. three\n\n- [x] done\n- [ ] open\n\n* other bullet\n+ and another\n',
  'a list that goes on after a blank line': '- a\n\n- b\n\ntext\n\n- c\n\n  ',
  'tables':
    'Intro\n| a | b |\n| --- | :-: |\n| 1 | `x` |\n| 2 | <br> |\n\nafter\n\nc | d\n--- | ---\n3 | 4\nnot a row?\n\ndone\n',
  'a table header that turns out to be text': 'Intro\n| a | b |\n| - | -x |\n\nmore\n\nfoo\na | b\n- | - |x\n\nend\n',
  'fences': '```ts\nconst a = 1;\n\n\nconst b = `x`;\n```\n\ntext\n~~~\nplain <b>\n~~~\n```nope\n# not a heading\n\n- not a list\n',
  'a fence that is not closed by its first ticks': '````md\n```js\n1\n```\n\ntext\n````\n\nafter\n\n```\na\n```x\nb\n```\n\nend\n',
  'indented code': 'para\n    still para\n\n    code\n\n    more code\n\nend\n',
  'quotes': '> a\nlazy\n\n> b\n> - c\n> - d\n\ntext\n> ```\n> x\n\n> after\n\nend\n',
  'link definitions at the end': 'See [one] and [two][2].\n\n## More\n\n[one] again\n\n[one]: https://example.com/1\n[2]: https://example.com/2 "Two"\n\nAfter [one].\n',
  'something that is a link definition for a moment': '[one] here\n\nText\n\n[one]: is not a link after all\n\nmore\n\ntext\n',
  'footnotes': 'A claim.[^1]\n\nMore.\n\n[^1]: The source of it, in many words.\n\nEnd\n',
  'HTML around other blocks':
    'before\n\n<details>\n<summary>More</summary>\n\n- a\n- b\n\n```sh\nls\n```\n\n</details>\n\nafter\n\n- list\n\nend\n',
  'HTML that is never closed': 'before\n\n<div style="color:red">\n\none\n\n<sup>\n\ntwo\n\n```sh\nls\n```\n\nthree\n',
  'inline HTML left open': 'a <b>bold\n\nnext\n\n- item\n\n</b>\n\nafter\n\nx <a href="https://example.com">y\n\nhttps://example.com/z\n\n</a> z\n\nhttps://example.com/q\n\nend\n',
  'a link left open in a table': '| a |\n| - |\n| <a href="https://example.com">x |\n\nhttps://example.com/z\n\n</a>\n\nhttps://example.com/z\n\nend\n',
  'an HTML table around text': 'x\n\n<table>\n\ntext\n\n<tr><td>\n\n- a\n\n</td></tr></table>\n\nafter\n\nend\n',
  'tags a document only has at its start': 'x\n\n<title>t</title>\n\ny\n\n<meta name="a">\n\n<!-- c -->\n\nz\n\n<body style="color:red">\n\nend\n\nend\n',
  'inline HTML in its place': 'H<sub>2</sub>O and <kbd>Ctrl</kbd>\n\na<br>b\n\n<b>c</b> d\n\n`<x>` and Vec<String> and <path>\n\nend\n\nend\n',
  'comments and raw text': 'a\n\n<!-- one\n\ntwo -->\n\nb\n\n<textarea>\n\nc\n\n</textarea>\n\nd\n\n<pre>\n\ne\n\n</pre>\n\nend\n',
  'pictures and files': 'MEDIA:/workspace/demo-app/a.png\n\n![x](https://example.com/a.png)\n\n![y](images/y.png) [z](docs/z.md)\n\nMEDIA:/workspace/demo-app/b.pdf\n\nend\n',
  'control characters': 'a\u001b[1m\u0007\n\n```sh\nx\u001b[0m\n```\n\n\u202eb\n\nend\n',
  'blank lines first': '\n\n    code\n\ntext\n\n\n\n\nmore\n',
  'nested too deeply': `text\n\nmore\n\n${'<div>'.repeat(120)}\n\nend\n\nend\n`,
};
for (const [name, reply] of Object.entries(REPLIES)) REPLIES[`${name}, CRLF`] = reply.replaceAll('\n', '\r\n');

/** Draws `reply` in steps and compares each with the whole text so far. */
function follow(reply: string, step: (at: number) => number): ReplyStream {
  const stream = new ReplyStream();
  for (let at = step(0); ; at += step(at)) {
    const text = reply.slice(0, at);
    const drawn = joinPieces(stream.draw(text, true));
    const whole = renderMarkdown(text, { cache: false });
    if (drawn !== whole) expect({ text, drawn }).toEqual({ text, drawn: whole });
    if (at >= reply.length) return stream;
  }
}

describe('a reply that is still being written', () => {
  it.each(Object.entries(REPLIES))('is the same as the whole text at every character: %s', (_, reply) => {
    const step = reply.length > 450 ? 4 : 1;
    const stream = follow(reply, () => step);
    expect(joinPieces(stream.draw(reply, false))).toBe(renderMarkdown(reply));
  });

  it('starts again when the text is replaced or shortened', () => {
    const stream = new ReplyStream();
    for (const text of ['# One\n\ntwo\n\nthree\n\nfour', '# One\n\nother\n\nthree', '# One', '', '```ts\nlet a', '```ts\nvar b']) {
      expect(joinPieces(stream.draw(text, true))).toBe(renderMarkdown(text));
    }
    expect(stream.draw('Something else', false)).toEqual([renderMarkdown('Something else')]);
  });

  it('gives the same pieces back when nothing on screen changes', () => {
    const stream = new ReplyStream();
    const pieces = stream.draw('One\n\nTwo', true);
    expect(stream.draw('One\n\nTwo\n', true)).toBe(pieces);
    expect(stream.draw('One\n\nTwo\n', false)).toBe(pieces);
  });

  it.each([
    ['ts', (i: number) => `/** Adds ${i}.\n * More about it. */\nexport async function add${i}(a = \`${i} \${b}\n\`): Promise<number> {\n  return (await load(a, (x) => x + ${i})) / 2; // done\n}\n\n`],
    ['python', (i: number) => `class Row${i}(Base):\n    """The row.\n\n    With 'more' text.\n    """\n\n    def load(self, n=${i}):\n        return f"{n} rows"  # done\n\n`],
    ['json', (i: number) => `  "key${i}": { "a": [${i}, true, null], "b": "text ${i}" },\n`],
    ['html', (i: number) => `<!-- part ${i} -->\n<div class="a${i}">\n  <b>text</b> &amp; more\n</div>\n<script>\nconst a = "${i}";\n</script>\n`],
    ['', (i: number) => `plain <line> ${i} & "more"\n`],
  ])('highlights only the end of a long open code block: %s', (lang, line) => {
    let code = '';
    for (let i = 0; code.length < 4500; i += 1) code += line(i);
    const stream = follow(`Here:\n\n\`\`\`${lang}\n${code}`, () => 197);
    const open = stream.draw(`Here:\n\n\`\`\`${lang}\n${code}`, true).at(-1);
    if (!open || typeof open === 'string') throw new Error('Expected the code block to be open');
    const rest = document.createElement('div');
    rest.innerHTML = open.rest;
    expect(rest.textContent!.length).toBeLessThan(3000);
  });

  it('is the same for random mixes of blocks', () => {
    // A fixed sequence, so that a failure can be repeated.
    let seed = 7;
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    const lines = [
      '', '', '', '', 'text', 'more *text* here', '- a', '- b', '  - c', '  d', '    e', '1. f', '2. g', '* h', '+', '-', '3.',
      '# i', '#', '===', '---', '- - -', '***', '| j | k |', '| - | - |', 'l | m', '--- | ---', '```', '```js', '~~~', '````',
      '   ```', 'let n = "o"; // p', '> q', '> - r', '>', '> ```', '<div>', '</div>', '<b>', 's <b>t', '</b> u', '<details>',
      '</details>', '<table>', '<tr><td>v', '</table>', '<br>', 'w<br>x', '<!--', '-->', '<a href="https://example.com/y">',
      '</a>', 'https://example.com/z', '[aa]', '[bb][aa]', '[aa]: /workspace/a.md', '[aa]: no link', '`cc', 'dd` ee', '**ff',
      'gg**', '<p>', '</p>', '<svg>', '</svg>', '<pre>', '</pre>', '<li>', '\thh', '- [ ] ii', '- [x]', 'MEDIA:/workspace/a.png',
      '&amp; & <', '<title>', '</title>', '\\', 'jj  ', '<sup>', '</sup>', '<frameset>', '<body>', '</body>', '<select>', '</select>',
    ];
    for (let round = 0; round < 60; round += 1) {
      const count = 3 + random(14);
      const reply = Array.from({ length: count }, () => lines[random(lines.length)]).join(random(8) ? '\n' : '\r\n');
      follow(reply, () => 2 + random(4));
    }
  });
});

const FORBIDDEN_ELEMENTS = 'script, iframe, style, form, textarea, select, object, embed, base, meta, dialog';
const SPOOFED_CONTROLS =
  '.iris-code-block, .iris-code-copy, .iris-media-slot, .iris-artifact-link, [data-artifact-path], [data-reveal-path], [data-remote-media], [data-media-preview-url], [data-iris-slot]';

function assertSafeDom(html: string, allowRealCodeBlocks = false): void {
  const root = document.createElement('div');
  root.innerHTML = html;
  expect(root.querySelector(FORBIDDEN_ELEMENTS)).toBeNull();
  for (const el of root.querySelectorAll('*')) {
    if (el.tagName === 'INPUT') {
      expect(el.getAttribute('type')).toBe('checkbox');
      expect(el.hasAttribute('disabled')).toBe(true);
    }
    for (const attr of el.attributes) {
      expect(attr.name.toLowerCase()).not.toMatch(/^on/);
      if (attr.name === 'href' || attr.name === 'src') {
        expect(attr.value.trim().toLowerCase()).not.toMatch(/^(?:javascript|vbscript):|data:text\/html/);
      }
    }
  }
  if (!allowRealCodeBlocks) {
    expect(root.querySelector(SPOOFED_CONTROLS)).toBeNull();
  }
}

describe('adversarial XSS and chunk-boundary sanitization parity', () => {
  const ADVERSARIAL: Record<string, { reply: string; hasRealCode?: boolean }> = {
    'split script tags across blocks and mid-tag': {
      reply:
        'Before\n\n<script>xss(1)</script>\n\nInline <script>\n\nxss(2)\n\n</script>\n\nAfter <ScRiPt src="https://evil.example/x.js"></ScRiPt>\n\nEnd',
    },
    'split img onerror and svg onload payloads': {
      reply:
        'Lead\n\n<img src=x onerror=xss(1)>\n\n<svg onload=xss(2)><script>xss(3)</script><desc><img src=y onerror=xss(4)></desc></svg>\n\nTail',
    },
    'javascript and mixed-case links across chunks': {
      reply:
        'Try [one](javascript:xss(1)) and [two](JaVaScRiPt:xss(2)).\n\n<a href="javascript:xss(3)" onclick="xss(4)">click</a>\n\n<a href="  java&#x09;script:xss(5)">tab</a>\n\nSafe',
    },
    'HTML comments hiding tags and unclosed comments': {
      reply:
        'Start\n\n<!-- <script>xss(1)</script> -->\n\n<!-- unclosed comment\n\n<img src=x onerror=xss(2)>\n\nStill text',
    },
    'unclosed style, iframe, textarea and template before later blocks': {
      reply:
        'One\n\n<style>body{display:none}\n\nTwo\n\n<iframe src="javascript:xss(1)">\n\nThree\n\n<template><img src=x onerror=xss(1)></template>\n\n```ts\nconst ok = 1;\n```\n\nDone',
      hasRealCode: true,
    },
    'mXSS math and form nesting across blank lines': {
      reply:
        'Intro\n\n<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=xss(1)&gt;"></table></mtext></math>\n\n<form><math><mtext></form><form><mglyph><style></math><img src=x onerror=xss(1)>\n\nAfter',
    },
    'raw HTML breakout inside open and nested fences': {
      reply:
        'Intro\n\n````md\n```html\n</pre></code><script>xss(1)</script>\n<img src=x onerror=xss(2)>\n<span class="iris-code-copy" onclick="xss(3)">fake</span>\n```\n````\n\n~~~html\n</pre></code><svg onload=xss(4)>\n~~~\n\n```html\n</pre></code><script>xss(5)</script>\n<img src=x onerror=xss(6)>',
      hasRealCode: true,
    },
    'spoofed Iris controls split across block boundaries': {
      reply:
        'First\n\n<div class="iris-code-block"><button class="iris-code-copy" onclick="xss(1)">Copy</button></div>\n\n<span class="iris-media-slot" data-media-path="%2Fetc%2Fpasswd" data-iris-slot="0">x</span>\n\n<button data-remote-media="image" data-remote-url="https://evil.example/a.png">Load</button>',
    },
  };

  it.each(Object.entries(ADVERSARIAL))('matches renderMarkdown and strips active markup at every step: %s', (_, { reply, hasRealCode }) => {
    const stream = new ReplyStream();
    for (let at = 1; at <= reply.length; at += 1) {
      const prefix = reply.slice(0, at);
      const drawn = joinPieces(stream.draw(prefix, true));
      const whole = renderMarkdown(prefix, { cache: false });
      if (drawn !== whole) expect({ prefix, drawn }).toEqual({ prefix, drawn: whole });
      assertSafeDom(drawn, Boolean(hasRealCode));
    }
    const finalHtml = joinPieces(stream.draw(reply, false));
    expect(finalHtml).toBe(renderMarkdown(reply));
    assertSafeDom(finalHtml, Boolean(hasRealCode));
  });

  it('sanitizes raw HTML breakout payloads inside a long open fence across the line-split boundary', () => {
    const hostileLine = (i: number) =>
      `<!-- ${i} --></pre></code><script>xss(${i})</script><img src=x onerror=xss(${i})><span class="iris-code-copy" onclick="xss(${i})">row ${i}</span>\n`;
    let code = '';
    for (let i = 0; code.length < 3200; i += 1) code += hostileLine(i);
    for (const lang of ['html', 'ts', '']) {
      const reply = `Intro\n\n\`\`\`${lang}\n${code}`;
      const stream = follow(reply, () => 173);
      const pieces = stream.draw(reply, true);
      const open = pieces.at(-1);
      expect(open && typeof open !== 'string').toBe(true);
      const joined = joinPieces(pieces);
      expect(joined).toBe(renderMarkdown(reply, { cache: false }));
      const root = document.createElement('div');
      root.innerHTML = joined;
      expect(root.querySelector('script, img, [onclick]')).toBeNull();
      expect(root.querySelectorAll('.iris-code-copy')).toHaveLength(1);
      expect(root.querySelector('code')!.textContent).toBe(code.trimEnd());
    }
  });

  it('resets incremental state across streaming->static->streaming transitions and consecutive fences', () => {
    const stream = new ReplyStream();
    const longComment = `/* ${'x'.repeat(2500)} */\nconst a = 1;\n`;
    const first = `Intro\n\n\`\`\`ts\n${longComment}`;
    expect(joinPieces(stream.draw(first, true))).toBe(renderMarkdown(first, { cache: false }));
    expect(joinPieces(stream.draw(first, false))).toBe(renderMarkdown(first));

    const withSecond = `${first}\`\`\`\n\nMiddle\n\n\`\`\`ts\n${Array.from({ length: 120 }, (_, i) => `const value_${i} = ${i};`).join('\n')}`;
    const pieces = stream.draw(withSecond, true);
    expect(joinPieces(pieces)).toBe(renderMarkdown(withSecond, { cache: false }));
    const open = pieces.at(-1);
    if (!open || typeof open === 'string') throw new Error('Expected open second code block');
    expect(open.lines.length).toBeGreaterThan(0);
    expect(joinPieces(stream.draw(withSecond, false))).toBe(renderMarkdown(withSecond));
  });

  it('falls back to full renderMarkdown if incremental growth throws', () => {
    const stream = new ReplyStream();
    const text = '# Heading\n\n```ts\nconst x = 1;';
    const internal = stream as unknown as { grow: (input: string) => unknown };
    const origGrow = internal.grow.bind(stream);
    internal.grow = () => {
      throw new Error('simulated parse failure');
    };
    expect(stream.draw(text, true)).toEqual([renderMarkdown(text, { cache: false })]);
    expect(stream.draw(text, false)).toEqual([renderMarkdown(text)]);

    internal.grow = origGrow;
    expect(joinPieces(stream.draw(`${text}\nconst y = 2;`, true))).toBe(
      renderMarkdown(`${text}\nconst y = 2;`, { cache: false }),
    );
  });
});
