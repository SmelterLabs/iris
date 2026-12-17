// @vitest-environment jsdom
/**
 * A reasoning step in the activity stream: one line when settled, and a contained block
 * with its own scroll while it is still arriving or after a click. jsdom does no layout,
 * so each test supplies the block's geometry (one pixel of height per character) and
 * checks what the components do with it.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActivityBlock, ActivityDetailMode, ActivityItem, LiveStatus } from '../transcript';
import ActivityStream from './ActivityStream.svelte';

const BOX_HEIGHT = 144;
const LIVE = { status: { label: 'Working', detail: 'thinking', needsInput: false } as LiveStatus, startedAtMs: 1 };

const SENTENCE = 'Compare the two configuration files and list what differs before changing anything. ';

function reasoning(id: string, text: string): ActivityItem {
  return { kind: 'reasoning', id, text };
}

function tool(id: string, state: 'done' | 'running' = 'done'): ActivityItem {
  return {
    kind: 'tool',
    id,
    name: 'read_file',
    summary: '/workspace/demo-app/build.config.js',
    state,
    durationSec: state === 'done' ? 0.2 : null,
    args: JSON.stringify({ path: '/workspace/demo-app/build.config.js' }),
    result: state === 'done' ? JSON.stringify({ success: true }) : null,
  };
}

function block(items: ActivityItem[], state: ActivityBlock['state'] = 'running'): ActivityBlock {
  return { kind: 'activity', id: 'turn-1/a0', items, state, durationSec: 17 };
}

interface Props {
  block: ActivityBlock;
  mode: ActivityDetailMode;
  choice: boolean | undefined;
  expandedItems: Record<string, boolean>;
  live: typeof LIVE | null;
  onToggle: (open: boolean) => void;
  onToggleItem: (id: string, open?: boolean) => void;
}

let mounted: Record<string, unknown> | null = null;
let transcript: HTMLDivElement | null = null;

/** Layout stand-in: the block is `BOX_HEIGHT` tall and its text one pixel per character. */
function layOut(box: HTMLElement) {
  const content = () => box.textContent?.length ?? 0;
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: content });
  Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => Math.min(content(), BOX_HEIGHT) });
  let top = box.scrollTop;
  Object.defineProperty(box, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, content() - Math.min(content(), BOX_HEIGHT)));
    },
  });
}

async function settle() {
  flushSync();
  await tick();
  flushSync();
}

const boxes = () => Array.from(document.querySelectorAll<HTMLElement>('[data-reasoning-box]'));

async function render(initial: Partial<Props> & { block: ActivityBlock }) {
  document.body.innerHTML = '';
  transcript = document.createElement('div');
  transcript.setAttribute('data-transcript-scroll', '');
  document.body.appendChild(transcript);
  const props = $state<Props>({
    mode: 'compact',
    choice: undefined,
    expandedItems: {},
    live: LIVE,
    onToggle: () => {},
    onToggleItem: () => {},
    ...initial,
  });
  mounted = mount(ActivityStream, { target: transcript, props });
  flushSync();
  boxes().forEach(layOut);
  await settle();
  return {
    props,
    box: () => boxes()[0] ?? null,
    /** Change the props, lay the blocks out again, then let the components react. */
    async update(change: () => void) {
      change();
      flushSync();
      boxes().forEach(layOut);
      await settle();
    },
    /** A scroll by the user to a position inside the block. */
    async scrollTo(position: number) {
      const current = boxes()[0];
      current.scrollTop = position;
      current.dispatchEvent(new Event('scroll'));
      await settle();
    },
  };
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('a reasoning step that is still arriving', () => {
  it('shows its whole text in a labelled block instead of one cut line', async () => {
    const text = `${SENTENCE.repeat(6)}\n1. Read the file.\n2. Run the tests.`;
    const view = await render({ block: block([tool('t-1'), reasoning('r-1', text)]) });
    const box = view.box()!;
    expect(box).not.toBeNull();
    // The whole text, line breaks included, with nothing cut off.
    expect(box.textContent).toBe(text);
    expect(box.textContent).not.toContain('…');
    expect(box.getAttribute('role')).toBe('group');
    expect(box.getAttribute('aria-label')).toBe('Reasoning, still arriving');
    expect(box.dataset.live).toBe('true');
    // It keeps the reasoning look, and sits under its own line.
    expect(box.classList.contains('iris-activity-reasoning')).toBe(true);
    const line = box.closest('.iris-activity-item')!.querySelector('button')!;
    expect(line.getAttribute('aria-expanded')).toBe('true');
    expect(line.textContent).toContain('Thinking');
  });

  it('is shown in the block even while it is still short', async () => {
    const view = await render({ block: block([reasoning('r-1', 'Look at the file first.')]) });
    expect(view.box()!.textContent).toBe('Look at the file first.');
    expect(view.box()!.hasAttribute('tabindex')).toBe(false);
  });

  it('follows new text to its end', async () => {
    const view = await render({ block: block([reasoning('r-1', SENTENCE.repeat(4))]) });
    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(8))]);
    });
    const box = view.box()!;
    expect(box.dataset.scrollable).toBe('true');
    expect(box.getAttribute('tabindex')).toBe('0');
    expect(box.scrollTop).toBe(SENTENCE.length * 8 - BOX_HEIGHT);
    expect(box.dataset.following).toBe('true');
    expect(box.dataset.fadeTop).toBe('true');
    expect(box.dataset.fadeBottom).toBe('false');

    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(12))]);
    });
    expect(box.scrollTop).toBe(SENTENCE.length * 12 - BOX_HEIGHT);
  });

  it('stops following when the user scrolls up and resumes at the end', async () => {
    const view = await render({ block: block([reasoning('r-1', SENTENCE.repeat(4))]) });
    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(8))]);
    });
    await view.scrollTo(100);
    expect(view.box()!.dataset.following).toBe('false');
    expect(view.box()!.dataset.fadeBottom).toBe('true');

    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(12))]);
    });
    expect(view.box()!.scrollTop).toBe(100);

    await view.scrollTo(SENTENCE.length * 12 - BOX_HEIGHT);
    expect(view.box()!.dataset.following).toBe('true');
    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(16))]);
    });
    expect(view.box()!.scrollTop).toBe(SENTENCE.length * 16 - BOX_HEIGHT);
  });

  it('keeps a scroll up whose event has not arrived yet when new text comes in', async () => {
    const view = await render({ block: block([reasoning('r-1', SENTENCE.repeat(4))]) });
    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(8))]);
    });
    // The user scrolls; the scroll event is still a frame away when the next text arrives.
    view.box()!.scrollTop = 100;
    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(12))]);
    });
    expect(view.box()!.scrollTop).toBe(100);
    expect(view.box()!.dataset.following).toBe('false');
  });

  it('can be closed by the user, and then shows its newest words on the line', async () => {
    const calls: Array<[string, boolean | undefined]> = [];
    const view = await render({
      block: block([reasoning('r-1', SENTENCE.repeat(8))]),
      onToggleItem: (id, open) => calls.push([id, open]),
    });
    document.querySelector<HTMLButtonElement>('[data-live-reasoning] button')!.click();
    expect(calls).toEqual([['r-1', false]]);

    await view.update(() => {
      view.props.expandedItems = { 'r-1': false };
    });
    expect(view.box()).toBeNull();
    const line = document.querySelector('[data-live-reasoning] button')!;
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(line.querySelector('.iris-activity-summary')!.textContent!.trim().startsWith('…')).toBe(true);
  });
});

describe('when the step is over', () => {
  const long = SENTENCE.repeat(8);

  it('goes back to one line when a tool call follows', async () => {
    const view = await render({ block: block([reasoning('r-1', long)]) });
    expect(view.box()).not.toBeNull();
    await view.update(() => {
      view.props.block = block([reasoning('r-1', long), tool('t-1', 'running')]);
    });
    expect(view.box()).toBeNull();
    const line = document.querySelector('[data-activity-item="reasoning"] button')!;
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(line.querySelector('.iris-activity-summary')!.textContent!.trim().startsWith('Compare the two')).toBe(true);
  });

  it('goes back to one line when the reply starts (the block is no longer the last)', async () => {
    const view = await render({ block: block([reasoning('r-1', long)]) });
    await view.update(() => {
      view.props.live = null;
    });
    expect(view.box()).toBeNull();
  });

  it('folds with the rest of the stream when the turn ends', async () => {
    const view = await render({ block: block([reasoning('r-1', long)]) });
    await view.update(() => {
      view.props.block = block([reasoning('r-1', long)], 'completed');
      view.props.live = null;
    });
    expect(view.box()).toBeNull();
    expect(document.querySelector('[data-activity-summary]')!.textContent).toContain('Thought for 17s');
  });

  it('opens the same block on a click, from its first line and without following', async () => {
    const view = await render({
      block: block([reasoning('r-1', long), tool('t-1')], 'completed'),
      live: null,
      choice: true,
      expandedItems: { 'r-1': true },
    });
    const box = view.box()!;
    expect(box.textContent).toBe(long);
    expect(box.getAttribute('aria-label')).toBe('Reasoning');
    expect(box.dataset.live).toBe('false');
    expect(box.dataset.following).toBeUndefined();
    await view.update(() => {});
    expect(box.scrollTop).toBe(0);
    expect(box.dataset.fadeBottom).toBe('true');
  });

  it('stays open when the user had opened it', async () => {
    const view = await render({
      block: block([reasoning('r-1', long)]),
      expandedItems: { 'r-1': true },
    });
    await view.update(() => {
      view.props.block = block([reasoning('r-1', long), tool('t-1', 'running')]);
    });
    expect(view.box()).not.toBeNull();
    expect(view.box()!.dataset.live).toBe('false');
  });
});

describe('several reasoning steps in one turn', () => {
  it('opens only the newest one that is still arriving', async () => {
    const view = await render({
      block: block([
        reasoning('r-1', SENTENCE.repeat(8)),
        tool('t-1'),
        reasoning('r-2', SENTENCE.repeat(7)),
        tool('t-2'),
        reasoning('r-3', `Third step. ${SENTENCE.repeat(6)}`),
      ]),
    });
    expect(boxes()).toHaveLength(1);
    expect(view.box()!.textContent!.startsWith('Third step.')).toBe(true);
    expect(document.querySelectorAll('[data-activity-item="reasoning"]')).toHaveLength(3);
    expect(document.querySelectorAll('[data-live-reasoning]')).toHaveLength(1);
  });

  it('opens none in a block that is not the last of the running turn', async () => {
    await render({ block: block([tool('t-1'), reasoning('r-1', SENTENCE.repeat(8))]), live: null });
    expect(boxes()).toHaveLength(0);
  });
});

describe('wheel inside the block', () => {
  async function scrollable() {
    const view = await render({ block: block([reasoning('r-1', SENTENCE.repeat(4))]) });
    await view.update(() => {
      view.props.block = block([reasoning('r-1', SENTENCE.repeat(8))]);
    });
    return view;
  }

  function wheel(el: HTMLElement, init: WheelEventInit = {}) {
    const event = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true, ...init });
    let reachedTranscript = false;
    const seen = () => (reachedTranscript = true);
    transcript!.addEventListener('wheel', seen);
    el.dispatchEvent(event);
    transcript!.removeEventListener('wheel', seen);
    return { event, reachedTranscript };
  }

  it('keeps the event to itself while the block can scroll that way', async () => {
    const view = await scrollable();
    const result = wheel(view.box()!);
    expect(result.event.defaultPrevented).toBe(false);
    expect(result.reachedTranscript).toBe(false);
  });

  it('hands a gesture that reaches the top on to the transcript', async () => {
    const view = await scrollable();
    Object.defineProperty(transcript!, 'scrollTop', { configurable: true, writable: true, value: 500 });
    wheel(view.box()!);
    await view.scrollTo(0);
    const result = wheel(view.box()!);
    expect(result.event.defaultPrevented).toBe(true);
    expect(transcript!.scrollTop).toBe(400);
  });

  it('leaves a new gesture at its end, and Ctrl+wheel, to the webview', async () => {
    const view = await scrollable();
    // At its end (following), a new gesture downwards is not the block's to handle.
    const down = wheel(view.box()!, { deltaY: 100 });
    expect(down.event.defaultPrevented).toBe(false);
    expect(down.reachedTranscript).toBe(true);
    const zoom = wheel(view.box()!, { ctrlKey: true });
    expect(zoom.event.defaultPrevented).toBe(false);
    expect(zoom.reachedTranscript).toBe(true);
  });
});
