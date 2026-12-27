// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inlineMediaCache, type InlineMediaResult } from '../inlineMedia';
import { renderMarkdown } from '../markdown';
import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
import ReplyMarkdown from './ReplyMarkdown.svelte';

let mounted: Record<string, unknown> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  inlineMediaCache.clear();
});

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

describe('ReplyMarkdown', () => {
  it('restores scroll offsets for each fence when streaming replaces the reply HTML', async () => {
    document.body.innerHTML = '<div data-transcript-scroll><div data-block="reply"></div></div>';
    const target = document.querySelector<HTMLElement>('[data-block="reply"]')!;
    const props = $state({
      text: '```text\nReview\n```\n\n```ts\nconst value = 1;',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target, props });
    flushSync();
    const bodies = () => target.querySelectorAll<HTMLElement>('.iris-code-block > pre');
    const [review, code] = bodies();
    review.scrollTop = 120;
    code.scrollTop = 42;
    code.scrollLeft = 18;

    props.text += '\nconst next = value + 1;';
    flushSync();
    await flushMicrotasks();

    const [newReview, newCode] = bodies();
    expect(newReview).not.toBe(review);
    expect(newCode.textContent).toContain('const next');
    expect(newReview.scrollTop).toBe(120);
    expect(newCode.scrollTop).toBe(42);
    expect(newCode.scrollLeft).toBe(18);
  });

  it('hydrates MEDIA: image directives and opens full-resolution preview on click', async () => {
    const onPreview = vi.fn<(subject: PreviewSubject) => void>();
    const loadMedia = vi.fn(
      async (_agentId: string, _path: string, mode: 'inline' | 'full'): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: 'bot-1.jpg',
        mime: 'image/jpeg',
        size: 42_000,
        width: 768,
        height: 768,
        dataUrl: mode === 'full' ? 'data:image/jpeg;base64,FULL' : 'data:image/jpeg;base64,INLINE',
        local: true,
        openable: true,
        reason: null,
      }),
    );

    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: '1. Desk Bot\n   MEDIA:C:\\demo\\cache\\bot-1.jpg',
        agentId: 'agent-alpha',
        onPreview,
        loadMedia,
      },
    });
    flushSync();
    await flushMicrotasks();

    const img = document.querySelector<HTMLImageElement>('button.iris-media-img-btn img');
    expect(img).not.toBeNull();
    expect(img?.src).toBe('data:image/jpeg;base64,INLINE');

    img?.closest('button')?.click();
    expect(onPreview).toHaveBeenCalledTimes(1);
    const subject = onPreview.mock.calls[0][0];
    expect(subject.fullscreen).toBe(true);
    expect(subject.title).toBe('bot-1.jpg');
    if ('video' in subject) throw new Error('Expected an image preview');
    const loaded = await subject.load();
    expect(loaded).toEqual({ kind: 'image', url: 'data:image/jpeg;base64,FULL' });
  });

  it('hydrates audio, video, openable vs non-openable files, and unavailable media slots', async () => {
    const openFile = vi.fn(async () => {});
    const openArtifact = vi.fn<(agentId: string, path: string) => void>();
    const loadMedia = vi.fn(async (_agentId: string, path: string): Promise<InlineMediaResult> => {
      if (path.endsWith('.mp3')) {
        return {
          status: 'ok',
          kind: 'audio',
          name: 'voice.mp3',
          mime: 'audio/mpeg',
          size: 12000,
          width: null,
          height: null,
          dataUrl: 'data:audio/mpeg;base64,AAA',
          local: true,
          openable: true,
          reason: null,
        };
      }
      if (path.endsWith('.mp4')) {
        return {
          status: 'ok',
          kind: 'video',
          name: 'clip.mp4',
          mime: 'video/mp4',
          size: 80000,
          width: null,
          height: null,
          dataUrl: 'data:video/mp4;base64,BBB',
          local: true,
          openable: true,
          reason: null,
        };
      }
      if (path.endsWith('.pdf')) {
        return {
          status: 'ok',
          kind: 'file',
          name: 'report.pdf',
          mime: null,
          size: 4096,
          width: null,
          height: null,
          dataUrl: null,
          local: true,
          openable: true,
          reason: null,
        };
      }
      if (path.endsWith('.exe')) {
        return {
          status: 'ok',
          kind: 'file',
          name: 'tool.exe',
          mime: null,
          size: 8192,
          width: null,
          height: null,
          dataUrl: null,
          local: true,
          openable: false,
          reason: null,
        };
      }
      return {
        status: 'unavailable',
        kind: 'image',
        name: 'gone.png',
        mime: null,
        size: null,
        width: null,
        height: null,
        dataUrl: null,
        local: true,
        openable: false,
        reason: 'File not found.',
      };
    });

    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: [
          'MEDIA:/tmp/voice.mp3',
          'MEDIA:/tmp/clip.mp4',
          'MEDIA:/tmp/report.pdf',
          'MEDIA:"/tmp/tool.exe"',
          'MEDIA:/tmp/gone.png',
        ].join('\n\n'),
        agentId: 'agent-alpha',
        onPreview: vi.fn(),
        loadMedia,
        openFile,
        openArtifact,
      },
    });
    flushSync();
    await flushMicrotasks();

    expect(document.querySelector('audio')?.src).toBe('data:audio/mpeg;base64,AAA');
    expect(document.querySelector('video')?.playsInline).toBe(true);
    expect(document.querySelector('video')?.src).toBe('data:video/mp4;base64,BBB');

    const fileBtn = document.querySelector<HTMLButtonElement>('button.iris-media-file-btn');
    expect(fileBtn?.textContent).toContain('report.pdf');
    fileBtn?.click();
    // A PDF is a format the Artifacts tab shows, so it opens there and not in another app.
    expect(openArtifact).toHaveBeenCalledWith('agent-alpha', '/tmp/report.pdf');
    expect(openFile).not.toHaveBeenCalled();

    // Non-openable executables must render as a non-interactive chip, never a launch button.
    const nonOpenable = document.querySelector('span.iris-media-file-chip');
    expect(nonOpenable?.textContent).toContain('tool.exe');
    expect(document.querySelectorAll('button.iris-media-file-btn')).toHaveLength(1);

    const unavail = document.querySelector('.iris-media-unavailable');
    expect(unavail?.textContent).toContain('gone.png');
    expect(unavail?.textContent).toContain('File not found.');
  });

  it('keeps completed players and size limits across summary, history and sibling updates', async () => {
    const paths = [1, 2, 3, 4, 5].map((i) => 'MEDIA:/demo/clip-' + i + '.mp4');
    const parent = $state({
      session: { agentId: 'agent-alpha', updatedAt: 1 },
      turn: { text: paths.join('\n\n'), streaming: false },
    });
    const loadMedia = vi.fn(async (_agentId: string, path: string): Promise<InlineMediaResult> => {
      const name = path.split('/').pop()!;
      const unavailable = ['clip-2.mp4', 'clip-5.mp4'].includes(name);
      return {
        status: unavailable ? 'unavailable' : 'ok',
        kind: 'video', name, mime: 'video/mp4', width: null, height: null,
        local: true, openable: true, size: unavailable ? null : 80000,
        dataUrl: unavailable ? null : 'data:video/mp4;base64,AAAA',
        reason: unavailable ? 'Exceeds 25 MB' : null,
      };
    });
    // ChatWorkspace keeps the keyed reply mounted and passes getters into new objects.
    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        get agentId() { return parent.session.agentId; },
        get text() { return parent.turn.text; },
        get streaming() { return parent.turn.streaming; },
        onPreview: vi.fn(), loadMedia,
      },
    });
    flushSync();
    await vi.waitFor(() => expect(document.querySelectorAll('video')).toHaveLength(3));
    const players = [...document.querySelectorAll('video')];
    const limits = [...document.querySelectorAll('.iris-media-unavailable')];
    expect(limits).toHaveLength(2);
    players[0].currentTime = 9;
    for (let i = 0; i < 10; i++) {
      parent.session = { ...parent.session, updatedAt: i + 2 };
      parent.turn = { ...parent.turn };
      flushSync();
      await flushMicrotasks();
      expect(players.every((v) => v.isConnected)).toBe(true);
      expect(limits.every((pill) => pill.isConnected)).toBe(true);
    }
    expect(loadMedia).toHaveBeenCalledTimes(5);

    inlineMediaCache.clear();
    parent.turn.text = 'Updated\n\n' + parent.turn.text.replace('clip-3', 'replacement');
    flushSync();
    await flushMicrotasks();
    expect(players[0].isConnected).toBe(true);
    expect(players[0].currentTime).toBe(9);
    expect(players[1].isConnected).toBe(false);
    expect(players[2].isConnected).toBe(true);
    expect(loadMedia).toHaveBeenCalledTimes(6);
    expect(loadMedia).toHaveBeenLastCalledWith('agent-alpha', '/demo/replacement.mp4', 'inline');

    parent.session.agentId = 'agent-beta';
    flushSync();
    expect(players[0].isConnected).toBe(false);
    await vi.waitFor(() => expect(loadMedia).toHaveBeenCalledTimes(11));
    expect(loadMedia).toHaveBeenCalledWith('agent-beta', '/demo/clip-1.mp4', 'inline');
  });

  it('prefers streaming URLs and retries failed audio with a fresh grant', async () => {
    let calls = 0;
    const loadMedia = async (): Promise<InlineMediaResult> => ({
      status: 'ok', kind: 'audio', name: 'track.mp3', mime: 'audio/mpeg',
      width: null, height: null, local: false, openable: false, size: 40000000,
      streamUrl: '/api/media/' + ++calls, dataUrl: 'data:audio/mpeg;base64,AAAA', reason: null,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props: {
      text: 'MEDIA:/demo/track.mp3', agentId: 'agent-alpha', loadMedia, onPreview: vi.fn(),
    } });
    flushSync();
    await vi.waitFor(() => expect(document.querySelector('audio')?.src).toMatch(/media\/1$/));
    document.querySelector('audio')!.dispatchEvent(new Event('error'));
    document.querySelector<HTMLButtonElement>('.iris-media-unavailable button')!.click();
    await vi.waitFor(() => expect(document.querySelector('audio')?.src).toMatch(/media\/2$/));
  });

  it('retains a video decode failure when streaming ends', async () => {
    const loadMedia = vi.fn(async (): Promise<InlineMediaResult> => ({
      status: 'ok', kind: 'video', name: 'broken.mp4', mime: 'video/mp4',
      width: null, height: null, local: true, openable: true, size: 12,
      dataUrl: 'data:video/mp4;base64,AAAA', reason: null,
    }));
    const props = $state({
      text: 'MEDIA:/demo/broken.mp4\n\nDone', agentId: 'agent-alpha',
      streaming: true, loadMedia, onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    document.querySelector('video')!.dispatchEvent(new Event('error'));
    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    expect(document.body.textContent).toContain('Video could not be played');
    expect(loadMedia).toHaveBeenCalledTimes(1);
  });

  it('defers fetching a trailing MEDIA: directive while streaming until streaming completes', async () => {
    const loadMedia = vi.fn(
      async (): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: 'shot.png',
        mime: 'image/png',
        size: 100,
        width: 10,
        height: 10,
        dataUrl: 'data:image/png;base64,AA==',
        local: true,
        openable: true,
        reason: null,
      }),
    );

    const props = $state({
      text: 'Preview:\nMEDIA:/tmp/shot.png',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
      loadMedia,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).not.toHaveBeenCalled();

    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).toHaveBeenCalledTimes(1);
  });

  it('loads a picture from the web on a click, keeps it, and leaves a linked one to its link', () => {
    const onPreview = vi.fn<(subject: PreviewSubject) => void>();
    const picture = '![Architecture](https://example.com/arch.png)';
    const props = $state({
      text: `${picture}\n\n[![Badge](https://example.com/badge.png)](https://example.com/docs)`,
      agentId: 'agent-alpha',
      onPreview,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    const waiting = () => [...document.querySelectorAll<HTMLElement>('[data-remote-media]')];
    const images = () => [...document.querySelectorAll<HTMLImageElement>('.iris-md img')];
    expect(images()).toEqual([]);
    expect(waiting().map((button) => button.textContent)).toEqual([
      'Load image from example.com· Architecture',
      'Load image from example.com· Badge',
    ]);

    waiting()[0].click();
    expect(images().map((img) => img.src)).toEqual(['https://example.com/arch.png']);
    expect(onPreview).not.toHaveBeenCalled();
    images()[0].click();
    expect(onPreview.mock.calls[0][0]).toMatchObject({ fullscreen: true, title: 'Architecture' });

    // The first click on a linked picture only loads it.
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    waiting()[0].dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    images()[1].click();
    expect(onPreview).toHaveBeenCalledTimes(1);

    // The text is drawn anew: what was loaded stays, another address waits.
    props.text = `${picture} and ![Other](https://example.com/other.png)`;
    flushSync();
    expect(images().map((img) => img.src)).toEqual(['https://example.com/arch.png']);
    expect(waiting()).toHaveLength(1);
  });

  it('opens a clicked file link or file path in the Artifacts tab', () => {
    const openArtifact = vi.fn<(agentId: string, path: string) => void>();
    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: 'Wrote [the plan](docs/plan.md) and `src/main.rs:12`. See [the site](https://example.com).',
        agentId: 'agent-alpha',
        onPreview: vi.fn(),
        openArtifact,
      },
    });
    flushSync();

    const links = document.querySelectorAll<HTMLElement>('[data-artifact-path]');
    expect(links).toHaveLength(2);
    links[0].querySelector('button')?.click();
    // A pointer click lands on the visible label.
    links[1].querySelector('code')?.click();
    expect(openArtifact.mock.calls).toEqual([
      ['agent-alpha', 'docs/plan.md'],
      ['agent-alpha', 'src/main.rs'],
    ]);

    document.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')?.addEventListener(
      'click',
      (e) => e.preventDefault(),
    );
    document.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')?.click();
    expect(openArtifact).toHaveBeenCalledTimes(2);
    expect(links[1].textContent).toBe('src/main.rs:12');
    expect(links[1].querySelector('button')?.getAttribute('aria-label')).toBe('Open src/main.rs in Artifacts');
  });

  it('opens a MEDIA: file the Artifacts tab can show there, and another kind in its own app', async () => {
    const openArtifact = vi.fn<(agentId: string, path: string) => void>();
    const openFile = vi.fn(async () => {});
    const loadMedia = vi.fn(
      async (_agentId: string, path: string): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'file',
        name: path.split('/').pop() ?? path,
        mime: null,
        size: 2048,
        width: null,
        height: null,
        dataUrl: null,
        local: true,
        openable: true,
        reason: null,
      }),
    );
    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: 'MEDIA:/workspace/demo-app/report.pdf\n\nMEDIA:/workspace/demo-app/budget.xlsx',
        agentId: 'agent-alpha',
        onPreview: vi.fn(),
        loadMedia,
        openFile,
        openArtifact,
      },
    });
    flushSync();
    await flushMicrotasks();

    const chips = document.querySelectorAll<HTMLButtonElement>('button.iris-media-file-btn');
    expect(chips).toHaveLength(2);
    expect(chips[0].title).toBe('Open /workspace/demo-app/report.pdf in Artifacts');
    chips[0].click();
    chips[1].click();
    expect(openArtifact.mock.calls).toEqual([['agent-alpha', '/workspace/demo-app/report.pdf']]);
    expect(openFile.mock.calls).toEqual([['agent-alpha', '/workspace/demo-app/budget.xlsx']]);
  });

  it('appends streaming list items incrementally, keeps earlier <li> DOM identity, and matches settled HTML', () => {
    const props = $state({
      text: '### Checklist\n\n- **Item 1**: ok\n- **Item 2**: ok\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();

    const root = document.querySelector<HTMLElement>('.iris-md')!;
    const headingBefore = root.querySelector('h3');
    const listBefore = root.querySelector('ul');
    const firstLiBefore = root.querySelector('ul > li');
    expect(firstLiBefore?.textContent).toContain('Item 1');

    let insertedLiCount = 0;
    const countLi = (records: MutationRecord[]) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof HTMLElement) {
            if (node.tagName === 'LI') insertedLiCount += 1;
            insertedLiCount += node.querySelectorAll('li').length;
          }
        }
      }
    };
    const observer = new MutationObserver(countLi);
    observer.observe(root, { childList: true, subtree: true });

    for (let i = 3; i <= 100; i += 2) {
      props.text += `- **Item ${i}**: ok\n- **Item ${i + 1}**: ok\n`;
      flushSync();
      countLi(observer.takeRecords());
    }
    observer.disconnect();

    expect(root.querySelector('h3')).toBe(headingBefore);
    expect(root.querySelector('ul')).toBe(listBefore);
    expect(root.querySelector('ul > li')).toBe(firstLiBefore);
    expect(root.querySelectorAll('ul > li')).toHaveLength(100);
    // Without incremental rendering, 49 ticks re-insert 4+6+...+100 = 2,548 <li> nodes.
    expect(insertedLiCount).toBeGreaterThanOrEqual(98);
    expect(insertedLiCount).toBeLessThan(180);

    // Settling renders exact canonical HTML matching renderMarkdown.
    props.streaming = false;
    flushSync();
    expect(root.innerHTML.replace(/<!--.*?-->/g, '')).toBe(renderMarkdown(props.text));
  });

  it('preserves <ol>, GFM task checkboxes, and blockquote <p> DOM identity across streaming', () => {
    const orderedProps = $state({
      text: '1. Step one\n2. Step two\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props: orderedProps });
    flushSync();
    const ol = document.querySelector('ol')!;
    const firstOlLi = ol.querySelector('li')!;
    orderedProps.text += '3. Step three\n4. Step four';
    flushSync();
    expect(document.querySelector('ol')).toBe(ol);
    expect(document.querySelector('ol > li')).toBe(firstOlLi);
    expect(document.querySelectorAll('ol > li')).toHaveLength(4);
    orderedProps.streaming = false;
    flushSync();
    expect(document.querySelector('.iris-md')!.innerHTML.replace(/<!--.*?-->/g, '')).toBe(
      renderMarkdown(orderedProps.text),
    );
    unmount(mounted);
    mounted = null;
    document.body.innerHTML = '';

    // Ordered list with start != 1 fails closed and stays byte-identical to renderMarkdown.
    const startProps = $state({
      text: '5. Step five\n6. Step six\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props: startProps });
    flushSync();
    expect(document.querySelector('.iris-md')!.innerHTML.replace(/<!--.*?-->/g, '')).toBe(
      renderMarkdown(startProps.text, { cache: false }),
    );
    unmount(mounted);
    mounted = null;
    document.body.innerHTML = '';

    // GFM task list preserves earlier <li> checkbox identity while streaming.
    const taskProps = $state({
      text: '- [x] Done task\n- [ ] Pending task\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props: taskProps });
    flushSync();
    const firstTaskLi = document.querySelector('ul > li')!;
    taskProps.text += '- [x] Third task\n- [ ] Fourth task';
    flushSync();
    expect(document.querySelector('ul > li')).toBe(firstTaskLi);
    expect(document.querySelectorAll('ul > li > input[type=checkbox][disabled]')).toHaveLength(4);
    taskProps.streaming = false;
    flushSync();
    expect(document.querySelector('.iris-md')!.innerHTML.replace(/<!--.*?-->/g, '')).toBe(
      renderMarkdown(taskProps.text),
    );
    unmount(mounted);
    mounted = null;
    document.body.innerHTML = '';

    const quoteProps = $state({
      text: '> Para 1\n>\n> Para 2\n>\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props: quoteProps });
    flushSync();
    const root = document.querySelector<HTMLElement>('.iris-md')!;
    const bq = root.querySelector('blockquote')!;
    const firstP = bq.querySelector('p')!;
    let insertedP = 0;
    const countP = (records: MutationRecord[]) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof HTMLElement) {
            if (node.tagName === 'P') insertedP += 1;
            insertedP += node.querySelectorAll('p').length;
          }
        }
      }
    };
    const observer = new MutationObserver(countP);
    observer.observe(root, { childList: true, subtree: true });
    for (let i = 3; i <= 80; i += 2) {
      quoteProps.text += `> Para ${i}\n>\n> Para ${i + 1}\n>\n`;
      flushSync();
      countP(observer.takeRecords());
    }
    observer.disconnect();
    expect(root.querySelector('blockquote')).toBe(bq);
    expect(root.querySelector('blockquote > p')).toBe(firstP);
    expect(root.querySelectorAll('blockquote > p')).toHaveLength(80);
    expect(insertedP).toBeGreaterThanOrEqual(78);
    expect(insertedP).toBeLessThan(130);
    quoteProps.streaming = false;
    flushSync();
    expect(root.innerHTML.replace(/<!--.*?-->/g, '')).toBe(renderMarkdown(quoteProps.text));
  });

  it('falls back cleanly on tight-to-loose, nested sub-lists, late link defs, XSS, and non-append edits', () => {
    const props = $state({
      text: '- [ref link][r]\n- Second item\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    const root = document.querySelector<HTMLElement>('.iris-md')!;
    expect(root.querySelectorAll('ul > li')).toHaveLength(2);
    expect(root.querySelector('ul > li > p')).toBeNull();

    // Blank line + item switches tight list -> loose list (<p>-wrapped).
    props.text += '\n- Third item\n';
    flushSync();
    expect(root.querySelectorAll('ul > li > p')).toHaveLength(3);
    expect(root.innerHTML.replace(/<!--.*?-->/g, '')).toBe(renderMarkdown(props.text, { cache: false }));

    // Late link definition resolves reference in item 1.
    props.text += '\n[r]: https://example.com/late';
    flushSync();
    const link = root.querySelector<HTMLAnchorElement>('a[href="https://example.com/late"]');
    expect(link?.textContent).toBe('ref link');
    expect(root.innerHTML.replace(/<!--.*?-->/g, '')).toBe(renderMarkdown(props.text, { cache: false }));

    // Non-append edit + XSS payloads stay sanitized identically to renderMarkdown.
    props.text = '- [x] Task\n- <img src=x onerror=xss(1)>\n- [bad](javascript:xss(1))';
    flushSync();
    expect(root.querySelector('[onerror]')).toBeNull();
    expect(root.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(root.querySelectorAll('input[type=checkbox][disabled]')).toHaveLength(1);
    expect(root.innerHTML.replace(/<!--.*?-->/g, '')).toBe(renderMarkdown(props.text, { cache: false }));
  });

  it('defers trailing MEDIA: inside a streaming list, hydrates once followed, and retains node on settle', async () => {
    const loadMedia = vi.fn(
      async (_agentId: string, _path: string): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: 'item.png',
        mime: 'image/png',
        size: 120,
        width: 10,
        height: 10,
        dataUrl: 'data:image/png;base64,AA==',
        local: true,
        openable: true,
        reason: null,
      }),
    );
    const props = $state({
      text: '- Item 1\n- MEDIA:/tmp/item.png',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
      loadMedia,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).not.toHaveBeenCalled();

    // Appending the next item makes item 2 non-trailing -> hydrates immediately.
    props.text += '\n- Item 3';
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).toHaveBeenCalledTimes(1);
    const img = document.querySelector<HTMLImageElement>('button.iris-media-img-btn img');
    expect(img?.src).toBe('data:image/png;base64,AA==');

    // Settling transfers the hydrated node without re-fetching.
    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).toHaveBeenCalledTimes(1);
    expect(document.querySelector<HTMLImageElement>('button.iris-media-img-btn img')).toBe(img);
  });
});
