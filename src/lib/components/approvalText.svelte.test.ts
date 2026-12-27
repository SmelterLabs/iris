// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_CHUNK_CHARS, APPROVAL_CHUNK_THRESHOLD } from '../approvalText';
import ApprovalText from './ApprovalText.svelte';

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function render(props: { text: string; command?: boolean; required?: boolean; unread?: boolean }) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const state = $state({ unread: props.unread ?? false });
  mounted.push(
    mount(ApprovalText, {
      target,
      props: {
        text: props.text,
        command: props.command ?? false,
        required: props.required ?? true,
        get unread() {
          return state.unread;
        },
        set unread(v: boolean) {
          state.unread = v;
        },
      },
    }),
  );
  flushSync();
  return { target, state };
}

describe('ApprovalText', () => {
  it('renders short commands and short Unicode text without chunk wrappers', () => {
    const ascii = 'git status --short\npnpm run check';
    const { target: t1 } = render({ text: ascii, command: true });
    const box1 = t1.querySelector<HTMLElement>('[data-approval-text="command"]')!;
    expect(box1.querySelectorAll('[data-approval-chunk]')).toHaveLength(0);
    expect(box1.innerHTML.replace(/<!--.*?-->/g, '')).toBe(ascii);

    const RLO = String.fromCodePoint(0x202e);
    const PDF = String.fromCodePoint(0x202c);
    const uni = `echo "\u0627\u0644\u0639\u0631\u0628\u064A\u0629 ${RLO}#${PDF}"`;
    const { target: t2 } = render({ text: uni, command: true });
    const box2 = t2.querySelector<HTMLElement>('[data-approval-text="command"]')!;
    expect(box2.querySelectorAll('[data-approval-chunk]')).toHaveLength(0);
    expect(box2.querySelectorAll('bdi')).toHaveLength(1);
    expect(box2.querySelectorAll('[data-approval-code]')).toHaveLength(2);
    expect(t2.querySelector('[data-approval-coded]')?.textContent).toContain('2 characters');
  });

  it.each([true, false])('chunks large payloads (command=%s) into coalesced ~4 KB blocks', (command) => {
    const line = '2026-12-27 INFO worker.sync src/lib/demo.ts:42 batch=18 ok=true\n';
    const text = line.repeat(650).slice(0, -1); // ~41 KB, > 10x threshold
    expect(text.length).toBeGreaterThan(APPROVAL_CHUNK_THRESHOLD * 9);
    const { target } = render({ text, command });
    const box = target.querySelector<HTMLElement>(`[data-approval-text="${command ? 'command' : 'description'}"]`)!;
    const chunks = box.querySelectorAll('[data-approval-chunk]');
    // Count-based win invariant: bounded ~4 KB chunks, NOT one DOM node per line (650 lines).
    expect(chunks.length).toBeGreaterThanOrEqual(9);
    expect(chunks.length).toBeLessThanOrEqual(14);
    expect(box.querySelectorAll('*')).toHaveLength(chunks.length);
    expect(box.textContent).toBe(text);
  });

  it('preserves every bidi, RTL, gap, and code marker across chunked adversarial text', () => {
    const RLO = String.fromCodePoint(0x202e);
    const PDF = String.fromCodePoint(0x202c);
    const ZWSP = String.fromCodePoint(0x200b);
    const line = `echo "\u65E5\u672C\u8A9E \u0627\u0644\u0639\u0631\u0628\u064A\u0629 ${RLO}#${PDF} ${ZWSP}"\n`;
    const text = line.repeat(180) + '\n\n\n\n' + line.repeat(20).slice(0, -1);
    const { target } = render({ text, command: true });
    const box = target.querySelector<HTMLElement>('[data-approval-text="command"]')!;
    expect(box.querySelectorAll('[data-approval-chunk]').length).toBeGreaterThan(1);
    expect(box.querySelectorAll('bdi')).toHaveLength(200);
    expect(box.querySelectorAll('[data-approval-code]')).toHaveLength(600);
    expect(box.querySelectorAll('[data-approval-gap]')).toHaveLength(1);
    expect(target.querySelector('[data-approval-coded]')?.textContent).toContain('600 characters');
    expect(box.textContent).not.toMatch(/\p{Cf}/u);
  });

  it('safely splits single-line unbroken commands without breaking surrogate pairs or combining marks', () => {
    const text =
      'x'.repeat(APPROVAL_CHUNK_CHARS - 1) +
      '\u{1F680}' +
      'y'.repeat(APPROVAL_CHUNK_CHARS - 2) +
      'e\u0301\u0323' +
      'z'.repeat(2000);
    const { target } = render({ text, command: true });
    const box = target.querySelector<HTMLElement>('[data-approval-text="command"]')!;
    const chunks = [...box.querySelectorAll('[data-approval-chunk]')];
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      const content = chunk.textContent ?? '';
      const first = content.charCodeAt(0);
      const last = content.charCodeAt(content.length - 1);
      expect(first < 0xdc00 || first > 0xdfff).toBe(true);
      expect(last < 0xd800 || last > 0xdbff).toBe(true);
      expect(/^[\p{M}\uFE0F]/u.test(content)).toBe(false);
    }
    expect(box.textContent).toBe(text);
  });

  it('keeps the read-to-the-end unread guard intact on chunked large commands', () => {
    const LINE = 18;
    const BOX = 6 * LINE;
    const linesOf = (el: Element) => (el.textContent ?? '').split('\n').length;
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return Math.min(linesOf(this) * LINE, BOX);
    });
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return linesOf(this) * LINE;
    });

    const text = Array.from({ length: 300 }, (_, i) => `echo step-${i + 1} && ls -la /workspace/demo`).join('\n');
    const { target, state } = render({ text, command: true, required: true });
    const box = target.querySelector<HTMLElement>('[data-approval-text="command"]')!;
    expect(box.querySelectorAll('[data-approval-chunk]').length).toBeGreaterThan(2);
    expect(state.unread).toBe(true);
    expect(target.querySelector('[data-approval-more]')?.textContent).toContain('read to the end to allow');

    // Mid-scroll stays unread.
    box.scrollTop = 100 * LINE;
    box.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(state.unread).toBe(true);

    // Reaching the real bottom marks the command read.
    box.scrollTop = 294 * LINE;
    box.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(state.unread).toBe(false);
    expect(target.querySelector('[data-approval-more]')).toBeNull();

    // Scrolling back up keeps it read.
    box.scrollTop = 0;
    box.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(state.unread).toBe(false);
  });
});
