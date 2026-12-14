import { describe, expect, it, vi } from 'vitest';
import {
  classifyMediaExtension,
  formatMediaSize,
  hasInlineMediaDirective,
  InlineMediaCache,
  isLocalMediaTarget,
  isRemoteHttpUrl,
  mediaBasename,
  parseMediaDirectiveAt,
  type InlineMediaResult,
} from './inlineMedia';

describe('inlineMedia classification and path detection', () => {
  it('classifies image, audio, video, and general files', () => {
    expect(classifyMediaExtension('C:\\cache\\preview.JPG')).toBe('image');
    expect(classifyMediaExtension('/tmp/voice.opus')).toBe('audio');
    expect(classifyMediaExtension('/tmp/demo.mp4')).toBe('video');
    expect(classifyMediaExtension('/tmp/report.pdf')).toBe('file');
    expect(classifyMediaExtension('https://example.com/pic.webp?w=800')).toBe('image');
  });

  it('distinguishes local/host paths from HTTP and data URLs', () => {
    expect(isLocalMediaTarget('C:\\workspace\\img.png')).toBe(true);
    expect(isLocalMediaTarget('D:/renders/shot.jpg')).toBe(true);
    expect(isLocalMediaTarget('/home/demo/cache/a.webp')).toBe(true);
    expect(isLocalMediaTarget('~/Pictures/chart.png')).toBe(true);
    expect(isLocalMediaTarget('file:///C:/demo/pic.png')).toBe(true);

    expect(isLocalMediaTarget('https://example.com/a.png')).toBe(false);
    expect(isLocalMediaTarget('data:image/png;base64,abc')).toBe(false);
    expect(isLocalMediaTarget('//cdn.example.com/a.png')).toBe(false);
    expect(isRemoteHttpUrl('https://example.com/a.png')).toBe(true);
  });

  it('extracts clean basenames from Windows, POSIX, and URL targets', () => {
    expect(mediaBasename('C:\\workspace\\cache\\demo-1-bot.jpg')).toBe('demo-1-bot.jpg');
    expect(mediaBasename('/home/demo/my%20chart.png')).toBe('my chart.png');
    expect(mediaBasename('https://example.com/a/photo.webp?v=2')).toBe('photo.webp');
  });

  it('formats byte sizes cleanly', () => {
    expect(formatMediaSize(512)).toBe('512 B');
    expect(formatMediaSize(2048)).toBe('2.0 KB');
    expect(formatMediaSize(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatMediaSize(null)).toBeNull();
  });
});

describe('parseMediaDirectiveAt', () => {
  it('parses bare Windows and POSIX MEDIA directives', () => {
    expect(parseMediaDirectiveAt('MEDIA:C:\\demo\\cache\\images\\bot-1.jpg\nNext line')).toEqual({
      raw: 'MEDIA:C:\\demo\\cache\\images\\bot-1.jpg',
      path: 'C:\\demo\\cache\\images\\bot-1.jpg',
      kind: 'image',
    });

    expect(parseMediaDirectiveAt('MEDIA:/home/demo/clip.mp3')).toEqual({
      raw: 'MEDIA:/home/demo/clip.mp3',
      path: '/home/demo/clip.mp3',
      kind: 'audio',
    });
  });

  it('supports paths with spaces, quotes, backticks, and trailing punctuation', () => {
    expect(parseMediaDirectiveAt('MEDIA:C:\\demo\\My Pictures\\bot preview.png. Next')).toEqual({
      raw: 'MEDIA:C:\\demo\\My Pictures\\bot preview.png',
      path: 'C:\\demo\\My Pictures\\bot preview.png',
      kind: 'image',
    });

    expect(parseMediaDirectiveAt('`MEDIA:/tmp/chart.webp` done')).toEqual({
      raw: '`MEDIA:/tmp/chart.webp`',
      path: '/tmp/chart.webp',
      kind: 'image',
    });

    expect(parseMediaDirectiveAt('MEDIA:"/tmp/my video.mp4"')).toEqual({
      raw: 'MEDIA:"/tmp/my video.mp4"',
      path: '/tmp/my video.mp4',
      kind: 'video',
    });
  });

  it('does not merge glued or space-separated MEDIA tags and matches arbitrary bare extensions', () => {
    const glued = parseMediaDirectiveAt('MEDIA:/a.pngMEDIA:/b.png');
    expect(glued?.path).toBe('/a.png');

    const spacedGlued = parseMediaDirectiveAt('MEDIA:/tmp/build notes.pyMEDIA:/tmp/chart.png');
    expect(spacedGlued?.path ?? '').not.toContain('MEDIA:');

    const logThenPng = parseMediaDirectiveAt('MEDIA:/tmp/run.log MEDIA:/tmp/chart.png');
    expect(logThenPng).toEqual({
      raw: 'MEDIA:/tmp/run.log',
      path: '/tmp/run.log',
      kind: 'file',
    });

    const arbitrary = parseMediaDirectiveAt('MEDIA:/tmp/script.py done');
    expect(arbitrary).toEqual({
      raw: 'MEDIA:/tmp/script.py',
      path: '/tmp/script.py',
      kind: 'file',
    });

    expect(parseMediaDirectiveAt('MEDIA:not-a-path')).toBeNull();
    expect(hasInlineMediaDirective('Here:\nMEDIA:C:\\demo\\a.jpg')).toBe(true);
    expect(hasInlineMediaDirective('Just plain text')).toBe(false);
  });
});

describe('InlineMediaCache', () => {
  const sample: InlineMediaResult = {
    status: 'ok',
    kind: 'image',
    name: 'a.png',
    mime: 'image/png',
    size: 100,
    width: 10,
    height: 10,
    dataUrl: 'data:image/png;base64,AA==',
    local: true,
    openable: true,
    reason: null,
  };

  it('drops stale grants across reconnects without evicting images', async () => {
    const cache = new InlineMediaCache(5, 1024, 2);
    const grant = { ...sample, dataUrl: null, streamUrl: '/api/media/old' };
    cache.set('alpha', '/a.png', 'inline', sample);
    cache.set('alpha', '/a.mp4', 'inline', grant);
    const pending = cache.getOrLoad('alpha', '/b.mp4', 'inline', async () => grant);
    cache.clearStreams();
    await pending;
    expect(cache.get('alpha', '/a.png', 'inline')).toEqual(sample);
    expect(cache.get('alpha', '/a.mp4', 'inline')).toBeUndefined();
    expect(cache.get('alpha', '/b.mp4', 'inline')).toBeUndefined();
  });

  it('deduplicates concurrent loads, skips caching failures, and enforces byte & count budgets', async () => {
    const cache = new InlineMediaCache(5, 1024, 2);
    const loader = vi.fn(async () => sample);
    const [a, b] = await Promise.all([
      cache.getOrLoad('agent-1', '/a.png', 'inline', loader),
      cache.getOrLoad('agent-1', '/a.png', 'inline', loader),
    ]);
    expect(a).toEqual(sample);
    expect(b).toEqual(sample);
    expect(loader).toHaveBeenCalledTimes(1);

    // Unavailable responses must NOT be cached so transient failures recover.
    const unavail: InlineMediaResult = { ...sample, status: 'unavailable', dataUrl: null, reason: 'Offline' };
    let attempts = 0;
    const flaky = vi.fn(async () => (++attempts === 1 ? unavail : sample));
    const first = await cache.getOrLoad('agent-1', '/flaky.png', 'inline', flaky);
    const second = await cache.getOrLoad('agent-1', '/flaky.png', 'inline', flaky);
    expect(first.status).toBe('unavailable');
    expect(second.status).toBe('ok');
    expect(flaky).toHaveBeenCalledTimes(2);

    // Byte budget evicts older entries even when count is below the limit.
    const big1 = { ...sample, dataUrl: 'x'.repeat(700) };
    const big2 = { ...sample, dataUrl: 'y'.repeat(700) };
    cache.set('agent-1', '/big1.png', 'inline', big1);
    cache.set('agent-1', '/big2.png', 'inline', big2);
    expect(cache.get('agent-1', '/big1.png', 'inline')).toBeUndefined();
    expect(cache.get('agent-1', '/big2.png', 'inline')).toEqual(big2);
  });
});
