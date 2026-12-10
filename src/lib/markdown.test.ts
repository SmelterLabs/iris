import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';

describe('renderMarkdown', () => {
  it('renders GFM tables inside a scrollable wrapper and highlights fenced code blocks', () => {
    const md = [
      '| Name | Value |',
      '| --- | --- |',
      '| Iris | Fast |',
      '',
      '```ts',
      'const x: number = 42;',
      '```',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('iris-table-wrap');
    expect(html).toContain('<td>Iris</td>');
    expect(html).toContain('iris-code-block');
    expect(html).toContain('data-copy-code=');
    expect(html).toContain('hljs-keyword');
  });

  it('adds rel=noopener noreferrer on rendered links', () => {
    const html = renderMarkdown('[Docs](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('turns Hermes MEDIA: directives and local markdown images into inline media slots', () => {
    const md = [
      '1. Desk Bot',
      '   MEDIA:C:\\demo\\cache\\bot-1.jpg',
      '2. Chart',
      '   ![Metrics](/home/demo/my%20chart.png)',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('class="iris-media-slot"');
    expect(html).toContain('data-media-kind="image"');
    expect(html).toContain(`data-media-path="${encodeURIComponent('C:\\demo\\cache\\bot-1.jpg')}"`);
    expect(html).toContain(`data-media-path="${encodeURIComponent('/home/demo/my chart.png')}"`);
    expect(html).toContain('data-media-alt="Metrics"');
  });

  it('keeps MEDIA: text literal inside fenced code blocks', () => {
    const md = '```text\nMEDIA:C:\\demo\\literal.png\n```';
    const html = renderMarkdown(md);
    expect(html).not.toContain('iris-media-slot');
    expect(html).toContain('MEDIA:C:\\demo\\literal.png');
  });

  it('renders remote HTTP media directives as clickable image, audio, or video elements', () => {
    expect(renderMarkdown('MEDIA:https://example.com/a.png')).toContain('data-media-preview-url="https://example.com/a.png"');
    expect(renderMarkdown('MEDIA:https://example.com/voice.mp3')).toContain('<audio controls');
    expect(renderMarkdown('MEDIA:https://example.com/clip.mp4')).toContain('<video controls');
  });
});
