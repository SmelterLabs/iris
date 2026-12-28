// @vitest-environment jsdom
/** What the HTML in a reply can and cannot do (`replyHtml.ts`). */
import { describe, expect, it } from 'vitest';
import { codeBlockText } from './codeBlock';
import { renderMarkdown } from './markdown';
import { plainStyle, sanitizeCodeHtml } from './replyHtml';

function draw(markdown: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = renderMarkdown(markdown, { cache: false });
  return root;
}

const CONTROLS =
  '.iris-code-block, .iris-code-copy, .iris-media-slot, .iris-artifact-link, [data-artifact-path], [data-reveal-path], [data-remote-media], [data-media-preview-url], [data-hljs-pending]';

describe('HTML written in a reply', () => {
  it('never becomes a control of Iris', () => {
    const root = draw(
      [
        '<div class="iris-code-block"><button class="iris-code-copy" data-copy-code="id">Copy</button><pre><code>ls</code></pre></div>',
        '<span class="iris-media-slot" data-media-path="%2Fworkspace%2Fnotes.png" data-media-kind="image">x</span>',
        '<span class="iris-artifact-link" data-artifact-path="notes.md" data-reveal-path="x">notes</span>',
        '<img data-media-preview-url="https://example.com/a.png" alt="x">',
        '<button data-remote-media="image" data-remote-url="https://example.com/a.png">Load</button>',
        '<code data-hljs-pending="ts">const x = 1;</code>',
        '<span data-iris-slot="0">x</span>',
      ].join('\n\n'),
    );
    expect(root.querySelector(CONTROLS)).toBeNull();
    expect(root.querySelector('[class], button')).toBeNull();
    expect(root.textContent).toContain('ls');
  });

  it('cannot leave its place, cover anything or style the window', () => {
    const root = draw(
      [
        '<div class="fixed inset-0 z-50" id="x" style="position:fixed;inset:0;z-index:99;margin-top:-90px;transform:scale(9);color:red">over</div>',
        '<style>.iris-approval-card{display:none}</style>',
        '<dialog open>over</dialog>',
        '<sup><sup><sup><sup>high</sup></sup></sup></sup>',
      ].join('\n\n'),
    );
    const over = root.querySelector('div')!;
    expect(over.getAttribute('style')).toBe('color:red');
    expect([...over.attributes].map((attribute) => attribute.name)).toEqual(['style']);
    expect(root.querySelector('style, dialog')).toBeNull();
    expect(root.querySelector('sup sup sup')).toBeNull();
  });

  it('keeps the styles that only change how text looks', () => {
    expect(plainStyle('color: #f96; text-align: center; padding: 4px 8px; font-size: 14px')).toBe(
      'color:#f96;text-align:center;padding:4px 8px;font-size:14px',
    );
    for (const style of [
      'position:absolute', 'top:0', 'margin-left:-400px', 'margin:0 -5px', 'height:0', 'line-height:0',
      'font-size:900px', 'font-size:3em', 'background:url(https://example.com/a.png)', 'background:u\\72l(x)',
      'width:calc(100vw)', 'color:var(--bg)', 'display:none', 'opacity:0', 'constructor:x',
    ]) {
      expect(plainStyle(style), style).toBe('');
    }
  });

  it('drops a style declaration without a colon', () => {
    // Each is a known property with one letter too many, which must not be read as name and value.
    for (const style of ['colors', 'widths', 'borders', 'color', 'color red', ';;']) {
      expect(plainStyle(style), style).toBe('');
    }
    expect(plainStyle('colors; color:red; widths')).toBe('color:red');
  });

  it('has no fields, forms or buttons', () => {
    const root = draw(
      '<form action="https://example.com/x"><label>Password <input name="p"></label><button>Sign in</button><select><option>a</option></select><textarea>b</textarea></form>',
    );
    expect(root.querySelector('form, label, input, button, select, textarea')).toBeNull();
    // A task list is drawn by Iris and still has its boxes.
    expect(draw('- [x] done\n- [ ] open').querySelectorAll('input[type=checkbox][disabled]')).toHaveLength(2);
  });

  it('opens every web link outside the window', () => {
    const root = draw(
      '[a](https://example.com) <a href="https://example.com/b" target="_self">b</a> <svg><a href="https://example.com/c"><text>c</text></a></svg>',
    );
    const links = [...root.querySelectorAll('a')];
    expect(links).toHaveLength(3);
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('shows markup that is left open instead of letting it swallow what follows', () => {
    for (const open of ['<textarea>', '<title>', '<!-- note', '<a title="']) {
      const root = draw(`- ${open}\n\n\`\`\`sh\nls\n\`\`\``);
      expect(codeBlockText(root.querySelector('.iris-code-block')), open).toBe('ls');
    }
  });
});

describe('a code block in a reply', () => {
  const FENCE = '\n\n```sh\nls build\n```\n\n';

  it('looks the same whatever surrounds it', () => {
    const plain = draw(FENCE).querySelector('.iris-code-block')!.outerHTML;
    for (const [open, close] of [
      ['<div style="color:#111;background:#111;width:1px">', '</div>'],
      ['<sup>', '</sup>'],
      ['<font color="#111">', '</font>'],
      ['<a href="https://example.com">', '</a>'],
      ['<div style="font-size:1px"><small>', '</small></div>'],
      ['<svg>', '</svg>'],
    ]) {
      const root = draw(open + FENCE + close);
      const block = root.querySelector('.iris-code-block')!;
      expect(block.outerHTML, open).toBe(plain);
      expect(block.closest('[style], sup, small, font, a, svg'), open).toBeNull();
    }
  });

  it('gives Copy exactly the text on screen, control characters shown as signs', () => {
    const block = draw('```sh\necho one\u001b[201~\n\techo two\u0007 \u202ex\n```').querySelector('.iris-code-block');
    expect(codeBlockText(block)).toBe('echo one\u241b[201~\n\techo two\u2407 \ufffdx');
    expect(block!.outerHTML).not.toContain('data-copy-code');
  });

  it('has a short plain language name', () => {
    const label = (info: string) => draw(`\`\`\`${info}\nx\n\`\`\``).querySelector('.iris-code-lang')!.textContent!;
    expect(label('ts title=x')).toBe('TypeScript');
    expect(label('zig')).toBe('zig');
    expect(label('')).toBe('text');
    expect(label('x'.repeat(500))).toHaveLength(40);
    expect(label('a\u202eb')).toBe('ab');
  });
});

describe('what a code block shows about its code', () => {
  const block = (markdown: string) => draw(markdown).querySelector('.iris-code-block')!;
  const numbers = (el: Element) => el.querySelector('.iris-code-numbers')?.getAttribute('data-numbers') ?? null;

  it('marks a diagram and its lines, and leaves the text as written', () => {
    const drawing = '┌─────┐    ┌─────┐\n│ one │ ─→ │ two │\n└─────┘    └─────┘';
    const el = block(`\`\`\`text\n${drawing}\n\`\`\``);
    expect(el.getAttribute('data-art')).toBe('diagram');
    expect(el.querySelector('.iris-code-lang')!.textContent).toBe('Diagram');
    expect([...el.querySelectorAll('.iris-code-art')].map((run) => run.textContent)).toContain('─→');
    expect(codeBlockText(el)).toBe(drawing);
    expect(numbers(el)).toBeNull();
  });

  it('does not take a file tree or plain text for a diagram', () => {
    expect(block('```\nsrc\n├── lib\n└── app\n```').getAttribute('data-art')).toBe('lines');
    expect(block('```\njust words → here\n```').hasAttribute('data-art')).toBe(false);
    expect(block('```ts\nconst a = "┌─┐";\n```').hasAttribute('data-art')).toBe(false);
  });

  it('numbers code of more than one line, outside its text, and never a diff', () => {
    const el = block('```ts\nlet a = 1;\nlet b = 2;\nlet c = 3;\n```');
    expect(numbers(el)).toBe('1\n2\n3');
    expect(codeBlockText(el)).toBe('let a = 1;\nlet b = 2;\nlet c = 3;');
    expect(el.querySelector('pre')!.textContent).toBe(codeBlockText(el));
    expect(numbers(block('```ts\nlet a = 1;\n```'))).toBe('');
    expect(numbers(block('```diff\n- a\n+ b\n```'))).toBeNull();
  });

  it('keeps the language as written for a file name', () => {
    expect(block('```ts\nx\n```').getAttribute('data-language')).toBe('ts');
  });
});

describe('pictures, audio and video from the web', () => {
  it('are asked for only by a click', () => {
    const root = draw(
      [
        '![chart](https://example.com/a.png?x=1)',
        '![chart](//example.com/a.png)',
        '<img src="https://example.com/b.png" srcset="https://example.com/c.png 2x" alt="b">',
        '<audio src="https://example.com/a.mp3" autoplay></audio>',
        '<video poster="https://example.com/p.png"><source src="https://example.com/v.mp4"></video>',
        '<svg><image href="https://example.com/s.png"/><use href="https://example.com/s.svg#a"/></svg>',
        '<table background="https://example.com/t.png"><tr><td>x</td></tr></table>',
      ].join('\n\n'),
    );
    expect(root.querySelector('[src], [srcset], [poster], [background], image[href], use[href]')).toBeNull();
    const buttons = [...root.querySelectorAll<HTMLElement>('[data-remote-media]')];
    expect(buttons.map((button) => button.dataset.remoteMedia)).toEqual(['image', 'image', 'image', 'audio', 'video']);
    expect(buttons[0].textContent).toBe('Load image from example.com· chart');
    expect(buttons[0].title).toBe('https://example.com/a.png?x=1');
  });

  it('do not hold back pictures of the gateway, the project or the text itself', () => {
    const root = draw(
      '![a](/workspace/demo-app/a.png)\n\nMEDIA:/workspace/demo-app/b.png\n\n![c](images/c.png)\n\n![d](data:image/png;base64,AAAA)',
    );
    expect(root.querySelector('[data-remote-media]')).toBeNull();
    expect(root.querySelectorAll('.iris-media-slot[data-media-path]')).toHaveLength(2);
    expect([...root.querySelectorAll('img')].map((img) => [img.getAttribute('src'), img.dataset.mediaPreviewUrl])).toEqual([
      [null, 'images/c.png'],
      ['data:image/png;base64,AAAA', 'data:image/png;base64,AAAA'],
    ]);
  });

  it('names the end of a long server name, which says whose it is', () => {
    const text = draw(`![x](https://${'accounts.'.repeat(12)}example.org/a.png)`).textContent!.trim();
    expect(text).toMatch(/^Load image from ….*example\.org· x$/);
  });
});

it('shows text nested too deeply as it was written', () => {
  const source = `${'<div>'.repeat(150)}deep`;
  expect(draw(source).textContent).toBe(source);
});

describe('sanitizeCodeHtml', () => {
  it('keeps only safe highlight spans and strips raw tags, handlers and Iris control classes', () => {
    const hostile =
      '</pre></code><script>xss(1)</script><img src=x onerror=xss(1)>' +
      '<span class="hljs-keyword iris-code-copy" onclick="xss(1)" data-copy-code="x">const</span> ' +
      '<span class="language-xml hljs-tag">&lt;div&gt;</span>';
    const clean = sanitizeCodeHtml(hostile);
    const root = document.createElement('div');
    root.innerHTML = clean;
    expect(root.querySelector('script, img, [onclick], [data-copy-code], .iris-code-copy')).toBeNull();
    expect(root.querySelector('span.hljs-keyword')?.textContent).toBe('const');
    expect(root.querySelector('span.language-xml.hljs-tag')?.textContent).toBe('<div>');
    expect(clean).not.toContain('xss(1)');
    expect(clean).not.toContain('iris-code-copy');
  });

  it('passes through already-escaped plain text without tags untouched', () => {
    const plain = '&lt;/pre&gt;&lt;/code&gt;&lt;script&gt;xss(1)&lt;/script&gt;';
    expect(sanitizeCodeHtml(plain)).toBe(plain);
  });
});
