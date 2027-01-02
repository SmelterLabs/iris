// @vitest-environment jsdom
import hljs from 'highlight.js/lib/core';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeBlockText } from '../codeBlock';
import { inlineMediaCache, type InlineMediaResult } from '../inlineMedia';
import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
import { renderMarkdown, ReplyStream } from '../markdown';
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
  it('does not render an unchanged text again when a refresh brings a new turn', () => {
    const draw = vi.spyOn(ReplyStream.prototype, 'draw');
    const parent = $state({ session: { agentId: 'agent-alpha' }, turn: { text: 'Some **text**', streaming: false } });
    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        get agentId() { return parent.session.agentId; },
        get text() { return parent.turn.text; },
        get streaming() { return parent.turn.streaming; },
        onPreview: vi.fn(),
      },
    });
    flushSync();
    for (let i = 0; i < 5; i += 1) {
      parent.session = { ...parent.session };
      parent.turn = { ...parent.turn };
      flushSync();
    }
    expect(draw).toHaveBeenCalledTimes(1);
    parent.turn = { ...parent.turn, text: 'Other text' };
    flushSync();
    expect(draw).toHaveBeenCalledTimes(2);
    draw.mockRestore();
    expect(document.body.textContent).toContain('Other text');
  });

  it('adds the same number of nodes for each delta however long the reply is', () => {
    const section = '## Part\n\nSome `code` and *words*.\n\n- one\n- two\n\n```ts\nconst a = 1;\n```\n\n';
    const added = (sections: number) => {
      const props = $state({
        text: section.repeat(sections) + 'Now', agentId: 'agent-alpha', streaming: true, onPreview: vi.fn(),
      });
      const target = document.body.appendChild(document.createElement('div'));
      const app = mount(ReplyMarkdown, { target, props });
      flushSync();
      const seen = new MutationObserver(() => {});
      seen.observe(target, { childList: true, subtree: true });
      for (let i = 0; i < 10; i += 1) {
        props.text += ' word';
        flushSync();
      }
      const nodes = seen.takeRecords().flatMap((record) => [...record.addedNodes]).length;
      expect(target.querySelector('.iris-md')!.textContent).toContain('Now' + ' word'.repeat(10));
      unmount(app);
      return nodes;
    };
    expect(added(40)).toBe(added(2));
  });

  it('keeps finished blocks, and the finished lines of an open fence, in place', () => {
    const code = Array.from({ length: 80 }, (_, i) => `export const value${i} = compute(${i}); // line ${i}`).join('\n');
    const props = $state({ text: 'First *part*.\n\n```ts\n', agentId: 'agent-alpha', streaming: true, onPreview: vi.fn() });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    const root = document.querySelector('.iris-md')!;
    const first = root.querySelector('p')!;
    const seen: Element[] = [];
    const whole = document.createElement('div');
    for (let at = 0; at < code.length; at += 120) {
      props.text += code.slice(at, at + 120);
      flushSync();
      whole.innerHTML = renderMarkdown(props.text, { cache: false });
      expect(root.querySelector('code')!.innerHTML).toBe(whole.querySelector('code')!.innerHTML);
      if (!seen.length && at >= 3200) seen.push(...[...root.querySelectorAll('.hljs-keyword')].slice(0, 10));
    }
    expect(seen).toHaveLength(10);
    expect(seen.every((word) => word.isConnected)).toBe(true);

    // The end of the reply changes nothing on screen: the block keeps its place and selection.
    const pre = root.querySelector('pre')!;
    props.streaming = false;
    flushSync();
    expect(root.querySelector('pre')).toBe(pre);
    expect(root.querySelector('p')).toBe(first);
    expect(pre.textContent).toBe(code);

    // Replacing an open fence with an empty fence of the same language clears stale code.
    props.streaming = true;
    props.text = '```ts\nlet stale = 1;';
    flushSync();
    expect(root.querySelector('code')!.textContent).toBe('let stale = 1;');
    props.text = '```ts\n```\n\nAfter';
    flushSync();
    expect(root.querySelector('code')!.textContent).toBe('');
    expect(root.querySelector('p')!.textContent).toBe('After');
  });

  it('keeps the scroll offsets of each fence while the reply grows', async () => {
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
    expect(newReview).toBe(review);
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

  it('incrementally highlights an actively streaming unclosed code fence and keeps it highlighted once closed', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    try {
      const props = $state({
        text: 'Intro\n\n```ts\nconst line0 = 0;',
        agentId: 'agent-alpha',
        streaming: true,
        onPreview: vi.fn(),
      });
      mounted = mount(ReplyMarkdown, { target: document.body, props });
      flushSync();
      for (let i = 1; i < 15; i += 1) {
        props.text += `\nconst line${i} = ${i};`;
        flushSync();
      }
      expect(document.querySelector('.iris-code-block .hljs-keyword')).not.toBeNull();
      expect(codeBlockText(document.querySelector('.iris-code-block'))).toContain('const line14 = 14;');

      props.text += '\n```';
      props.streaming = false;
      flushSync();
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      expect(document.querySelector('.iris-code-block .hljs-keyword')).not.toBeNull();
      expect(codeBlockText(document.querySelector('.iris-code-block'))).toContain('const line14 = 14;');
    } finally {
      spy.mockRestore();
    }
  });

  it('lazily highlights deferred code blocks via IntersectionObserver when they enter view', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    const originalIO = globalThis.IntersectionObserver;
    const observed: Element[] = [];
    let trigger!: IntersectionObserverCallback;
    const MockObserver = function (this: IntersectionObserver, cb: IntersectionObserverCallback) {
      trigger = cb;
      return {
        root: null,
        rootMargin: '',
        scrollMargin: '',
        thresholds: [],
        observe: (el: Element) => {
          observed.push(el);
        },
        unobserve: () => {},
        disconnect: () => {},
        takeRecords: () => [],
      };
    } as unknown as typeof IntersectionObserver;
    globalThis.IntersectionObserver = MockObserver;
    try {
      const blockBody = Array.from({ length: 40 }, (_, i) => `export const value_${i}: number = ${i} * 3;`).join('\n');
      const md = Array.from({ length: 20 }, (_, i) => `### Block ${i}\n\n\`\`\`ts\n${blockBody}\n\`\`\``).join('\n\n');
      mounted = mount(ReplyMarkdown, {
        target: document.body,
        props: { text: md, agentId: 'agent-alpha', streaming: false, onPreview: vi.fn() },
      });
      flushSync();

      const syncCalls = spy.mock.calls.length;
      expect(syncCalls).toBeGreaterThan(0);
      expect(syncCalls).toBeLessThan(20);
      expect(observed.length).toBe(20 - syncCalls);

      const lastCode = observed[observed.length - 1] as HTMLElement;
      const beforeText = codeBlockText(lastCode.closest('.iris-code-block'));
      expect(lastCode.querySelector('.hljs-keyword')).toBeNull();
      trigger([{ isIntersecting: true, target: lastCode } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      expect(spy).toHaveBeenCalledTimes(syncCalls + 1);
      expect(lastCode.querySelector('.hljs-keyword')).not.toBeNull();
      expect(codeBlockText(lastCode.closest('.iris-code-block'))).toBe(beforeText);
    } finally {
      globalThis.IntersectionObserver = originalIO;
      spy.mockRestore();
    }
  });

  it('never executes or injects raw HTML while streaming hostile open code blocks', () => {
    const hostileLine = (i: number) =>
      `</pre></code><script>window.__xss=${i}</script><img src=x onerror="window.__xss=${i}"><div class="iris-code-copy">${i}</div>`;
    const code = Array.from({ length: 40 }, (_, i) => hostileLine(i)).join('\n');
    const props = $state({ text: 'Intro\n\n```html\n', agentId: 'agent-alpha', streaming: true, onPreview: vi.fn() });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    const root = document.querySelector('.iris-md')!;
    for (let at = 0; at < code.length; at += 150) {
      props.text += code.slice(at, at + 150);
      flushSync();
      expect(root.querySelector('script, img, [onerror]')).toBeNull();
      expect(root.querySelectorAll('.iris-code-copy')).toHaveLength(1);
    }
    props.streaming = false;
    flushSync();
    expect(codeBlockText(root.querySelector('.iris-code-block'))).toBe(code);
    expect(root.innerHTML.replaceAll('<!---->', '')).toBe(renderMarkdown(props.text));
  });

  it('recovers cleanly if open-code DOM diverges, goes missing, or throws on insert', () => {
    const longCode = Array.from({ length: 60 }, (_, i) => `export const n${i} = ${i};`).join('\n');
    const props = $state({
      text: `Lead\n\n\`\`\`ts\n${longCode}`,
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    const root = document.querySelector('.iris-md')!;
    expect(codeBlockText(root.querySelector('.iris-code-block'))).toBe(longCode);

    // 1. External truncation of childNodes inside the open <code> triggers clean rebuild.
    const codeEl = root.querySelector('.iris-code-block > pre > code')!;
    codeEl.replaceChildren();
    props.text += '\nexport const next = 60;';
    flushSync();
    expect(codeBlockText(root.querySelector('.iris-code-block'))).toBe(`${longCode}\nexport const next = 60;`);

    // 2. Missing open-code <code> element triggers fail-safe fallback to full renderMarkdown.
    root.querySelector('.iris-code-block > pre > code')!.remove();
    props.text += '\nexport const afterMissing = 61;';
    flushSync();
    expect(codeBlockText(root.querySelector('.iris-code-block'))).toBe(
      `${longCode}\nexport const next = 60;\nexport const afterMissing = 61;`,
    );

    // 3. Throwing insertAdjacentHTML triggers fail-safe fallback without losing content.
    props.text = 'Lead\n\n```ts\nconst fresh = 1;';
    flushSync();
    const freshCode = root.querySelector('.iris-code-block > pre > code')!;
    const spy = vi.spyOn(freshCode, 'insertAdjacentHTML').mockImplementation(() => {
      throw new Error('DOM write blocked');
    });
    props.text = 'Lead\n\n```ts\nconst fresh = 1;\nconst second = 2;';
    flushSync();
    spy.mockRestore();
    expect(codeBlockText(root.querySelector('.iris-code-block'))).toBe('const fresh = 1;\nconst second = 2;');

    // 4. Switching agentId mid-stream re-populates the new open-code element cleanly.
    props.agentId = 'agent-beta';
    props.text = 'Lead\n\n```ts\nconst switched = 3;';
    flushSync();
    expect(codeBlockText(root.querySelector('.iris-code-block'))).toBe('const switched = 3;');
  });

  it('keeps finalized copy blocks, mermaid fences, local media, remote media and links working while later blocks stream', async () => {
    const openArtifact = vi.fn<(agentId: string, path: string) => void>();
    const loadMedia = vi.fn(
      async (_agentId: string, _path: string): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: 'chart.png',
        mime: 'image/png',
        size: 12_000,
        width: 320,
        height: 200,
        dataUrl: 'data:image/png;base64,CHART',
        local: true,
        openable: true,
        reason: null,
      }),
    );
    const finalized = [
      'See [the plan](docs/plan.md) and [the site](https://example.com).',
      '```ts\nconst first = 1;\n```',
      '```mermaid\ngraph TD; A-->B;\n```',
      'MEDIA:/workspace/demo-app/chart.png',
      '![remote chart](https://example.com/chart.png)',
    ].join('\n\n');
    const props = $state({
      text: `${finalized}\n\nTrailing paragraph\n\n\`\`\`ts\nconst live = 1;`,
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
      loadMedia,
      openArtifact,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();

    const root = document.querySelector('.iris-md')!;
    const firstBlock = root.querySelectorAll('.iris-code-block')[0];
    const mermaidBlock = root.querySelectorAll('.iris-code-block')[1];
    const hydratedImg = root.querySelector<HTMLImageElement>('button.iris-media-img-btn img');
    expect(hydratedImg?.src).toBe('data:image/png;base64,CHART');

    // Click the remote media button while the reply is still streaming.
    root.querySelector<HTMLButtonElement>('[data-remote-media="image"]')?.click();
    flushSync();
    const remoteImg = root.querySelector<HTMLImageElement>('img[src="https://example.com/chart.png"]');
    expect(remoteImg).not.toBeNull();

    // Keep streaming more lines into the trailing open code block.
    for (let i = 2; i <= 10; i += 1) {
      props.text += `\nconst live${i} = ${i};`;
      flushSync();
    }

    // Earlier finalized elements stayed in place and interactive.
    expect(root.querySelectorAll('.iris-code-block')[0]).toBe(firstBlock);
    expect(root.querySelectorAll('.iris-code-block')[1]).toBe(mermaidBlock);
    expect(root.querySelector<HTMLImageElement>('button.iris-media-img-btn img')).toBe(hydratedImg);
    expect(root.querySelector<HTMLImageElement>('img[src="https://example.com/chart.png"]')).toBe(remoteImg);
    expect(codeBlockText(firstBlock)).toBe('const first = 1;');
    expect(codeBlockText(mermaidBlock)).toBe('graph TD; A-->B;');
    expect(codeBlockText(root.querySelectorAll('.iris-code-block')[2])).toContain('const live10 = 10;');
    expect(loadMedia).toHaveBeenCalledTimes(1);

    root.querySelector<HTMLElement>('[data-artifact-path] button')?.click();
    expect(openArtifact).toHaveBeenCalledWith('agent-alpha', 'docs/plan.md');
    const extLink = root.querySelector<HTMLAnchorElement>('a[href="https://example.com"]');
    expect(extLink?.getAttribute('target')).toBe('_blank');
    expect(extLink?.getAttribute('rel')).toBe('noopener noreferrer');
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

it('appends streaming GFM table rows incrementally while preserving earlier <tr> DOM identity, scrollLeft, and final settled HTML parity', async () => {
    const props = $state({
      text: '### Metrics\n\n| Id | Label | Value |\n| :--- | :---: | ---: |\n| `r0` | **Row 0** | 0 |\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    mounted = mount(ReplyMarkdown, { target: host, props });
    flushSync();

    const wrap = host.querySelector<HTMLElement>('.iris-table-wrap')!;
    const tbody = host.querySelector('tbody')!;
    const firstRow = tbody.children[0]!;
    expect(wrap).not.toBeNull();
    expect(tbody.children).toHaveLength(1);
    wrap.scrollLeft = 84;

    let addedTrCount = 0;
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof HTMLElement) {
            if (node.tagName === 'TR') addedTrCount += 1;
            else addedTrCount += node.querySelectorAll('tr').length;
          }
        }
      }
    });
    observer.observe(host, { childList: true, subtree: true });

    // Stream 39 more rows, mixing partial mid-row deltas and completed lines.
    let tenthRow: Element | null = null;
    for (let r = 1; r < 40; r++) {
      if (r % 5 === 0) {
        props.text += `| \`r${r}\` | **Row ${r}`;
        flushSync();
        expect(tbody.children[0]).toBe(firstRow);
        expect(tbody.children).toHaveLength(r + 1);
        props.text += `** | ${r} |\n`;
      } else {
        props.text += `| \`r${r}\` | **Row ${r}** | ${r} |\n`;
      }
      flushSync();
      expect(host.querySelector('tbody')).toBe(tbody);
      expect(tbody.children[0]).toBe(firstRow);
      expect(firstRow.isConnected).toBe(true);
      expect(wrap.scrollLeft).toBe(84);
      if (r === 10) tenthRow = tbody.children[10];
      if (r > 10) expect(tbody.children[10]).toBe(tenthRow);
    }

    await flushMicrotasks();
    observer.disconnect();
    expect(tbody.children).toHaveLength(40);
    // Linear O(N): 39 completed rows + 7 partial-row previews (vs 820+ quadratic rebuilds).
    expect(addedTrCount).toBeLessThanOrEqual(50);

    // Settling streaming=false renders the exact same final innerHTML as a fresh non-streaming mount.
    const finalText = props.text;
    props.streaming = false;
    flushSync();
    const settledHtml = host.querySelector('.iris-md')!.innerHTML;

    const refHost = document.createElement('div');
    document.body.appendChild(refHost);
    const refMounted = mount(ReplyMarkdown, {
      target: refHost,
      props: { text: finalText, agentId: 'agent-alpha', streaming: false, onPreview: vi.fn() },
    });
    flushSync();
    const refHtml = refHost.querySelector('.iris-md')!.innerHTML;
    unmount(refMounted);
    expect(settledHtml).toBe(refHtml);
  });

  it('hydrates MEDIA: slots and remote media in streaming tables, handles non-append fallback, and settles identically', async () => {
    const loadMedia = vi.fn(
      async (_agentId: string, path: string): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: path.split('/').pop()!,
        mime: 'image/png',
        size: 128,
        width: 10,
        height: 10,
        dataUrl: 'data:image/png;base64,AA==',
        local: true,
        openable: true,
        reason: null,
      }),
    );
    const props = $state({
      text: '| Asset | Note |\n| --- | --- |\n| MEDIA:/tmp/cell-1.png | |\n',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
      loadMedia,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    // Trailing MEDIA: slot in the last cell defers while nothing follows it.
    expect(loadMedia).not.toHaveBeenCalled();

    // Once a second row arrives, the earlier row's MEDIA: slot hydrates and stays mounted.
    props.text += '| ![Remote](https://example.com/table-chart.png) | <img src=x onerror=xss(1)> |\n';
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).toHaveBeenCalledTimes(1);
    expect(loadMedia).toHaveBeenCalledWith('agent-alpha', '/tmp/cell-1.png', 'inline');
    const imgBtn = document.querySelector<HTMLElement>('button.iris-media-img-btn');
    expect(imgBtn).not.toBeNull();
    expect(document.querySelector('[data-remote-media]')?.textContent).toContain('Load image from example.com');
    expect(document.body.innerHTML).not.toContain('onerror');

    // Mid-stream non-append rewrite falls back cleanly without breaking rendering.
    props.text = 'Rewritten prefix\n\n' + props.text + '\nDone.';
    flushSync();
    await flushMicrotasks();
    expect(document.body.textContent).toContain('Rewritten prefix');
    expect(document.body.textContent).toContain('Done.');
    // Already-hydrated media slot is retained rather than re-fetched.
    expect(loadMedia).toHaveBeenCalledTimes(1);

    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    expect(document.querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('verifies file pills against the chat folder, demoting missing files and opening resolved dot-folder matches directly', async () => {
    const openArtifact = vi.fn<(agentId: string, path: string) => void>();
    const checkFiles = vi.fn(async (_agentId: string, _root: string | null, paths: string[]) =>
      paths.map((p) => {
        if (p === 'current-work.md') return { status: 'found' as const, path: '.claude/current-work.md' };
        if (p === 'config.json') return { status: 'ambiguous' as const, paths: ['a/config.json', 'b/config.json'] };
        if (p === 'remote-only.ts') return { status: 'unknown' as const };
        return { status: 'missing' as const };
      }),
    );
    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: 'Check `current-work.md`, `example.json`, `config.json`, `src/gone.ts`, and `remote-only.ts`.',
        agentId: 'agent-alpha',
        cwd: '/workspace/demo-app',
        onPreview: vi.fn(),
        openArtifact,
        checkFiles,
      },
    });
    flushSync();
    // Before verification finishes, nothing is styled as a clickable purple pill.
    expect(document.querySelectorAll('[data-artifact-path]')).toHaveLength(0);

    await flushMicrotasks();
    await flushMicrotasks();
    expect(checkFiles).toHaveBeenCalledTimes(1);
    expect(checkFiles).toHaveBeenCalledWith('agent-alpha', '/workspace/demo-app', [
      'current-work.md',
      'example.json',
      'config.json',
      'src/gone.ts',
      'remote-only.ts',
    ]);

    // Only real (found/ambiguous) and unverifiable (unknown) pills stay purple and clickable.
    const clickable = [...document.querySelectorAll<HTMLElement>('[data-artifact-path]')];
    expect(clickable.map((el) => el.textContent)).toEqual(['current-work.md', 'config.json', 'remote-only.ts']);

    // Missing files stay plain neutral code pills: no icon, no button, clicking does nothing.
    const missing = [...document.querySelectorAll<HTMLElement>('[data-artifact-state="missing"]')];
    expect(missing.map((el) => el.textContent)).toEqual(['example.json', 'src/gone.ts']);
    for (const el of missing) {
      expect(el.classList.contains('iris-artifact-link')).toBe(false);
      expect(el.querySelector('button')).toBeNull();
      el.querySelector('code')?.click();
    }

    // Clicking the resolved dot-folder bare name opens its resolved path directly.
    clickable[0].querySelector('code')?.click();
    // Clicking the ambiguous pill opens by bare name so Artifacts shows the picker.
    clickable[1].querySelector('code')?.click();
    expect(openArtifact.mock.calls).toEqual([
      ['agent-alpha', '.claude/current-work.md'],
      ['agent-alpha', 'config.json'],
    ]);
  });

  it('holds a trailing streaming file pill neutral until more text follows or streaming ends', async () => {
    const checkFiles = vi.fn(async (_agentId: string, _root: string | null, paths: string[]) =>
      paths.map((p) => ({ status: 'found' as const, path: p })),
    );
    const props = $state({
      text: 'See `notes.md`',
      agentId: 'agent-alpha',
      cwd: '/workspace/demo-app',
      streaming: true,
      onPreview: vi.fn(),
      checkFiles,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    expect(checkFiles).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-artifact-path]')).toHaveLength(0);

    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(checkFiles).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('[data-artifact-path]')).toHaveLength(1);
  });

  it('re-checks missing pills once a streaming turn finishes so newly created files become clickable', async () => {
    let created = false;
    const checkFiles = vi.fn(async (_agentId: string, _root: string | null, paths: string[]) =>
      paths.map((p) => (created ? { status: 'found' as const, path: p } : { status: 'missing' as const })),
    );
    const props = $state({
      text: 'Creating `report.md` now...',
      agentId: 'agent-alpha',
      cwd: '/workspace/demo-app',
      streaming: true,
      onPreview: vi.fn(),
      checkFiles,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(document.querySelectorAll('[data-artifact-path]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-artifact-state="missing"]')).toHaveLength(1);

    created = true;
    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(checkFiles).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('[data-artifact-path]')).toHaveLength(1);
  });
});
