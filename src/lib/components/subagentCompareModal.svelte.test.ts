// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { SubagentState } from '../subagents';
import {
  COMPARE_LABEL_MAX,
  compareStatus,
  compareWorkerLabel,
  pickCompareColumns,
} from '../subagentCompare';

type TranscriptRead = (
  agentId: string,
  sessionId: string,
  subagentId: string,
  limit?: number,
  cursor?: string | null,
) => Promise<unknown>;

/** A test replaces `read` to decide what the gateway answers; null is the default answer. */
const gateway = vi.hoisted(() => ({ read: null as TranscriptRead | null }));

function page(subagentId: string, messages: unknown[], nextCursor: string | null = null) {
  return {
    sessionId: 'sess-1',
    subagentId,
    childSessionId: `child-${subagentId}`,
    available: true,
    running: false,
    nextCursor,
    messages,
  };
}

vi.mock('../ipc', () => ({
  getSubagentTranscript: vi.fn(
    async (agentId: string, sessionId: string, subagentId: string, limit?: number, cursor?: string | null) =>
      gateway.read
        ? gateway.read(agentId, sessionId, subagentId, limit, cursor)
        : page(subagentId, [
            { role: 'user', content: 'Review the design' },
            { role: 'assistant', content: `## Verdict\n\nDetailed answer from **${subagentId}**` },
          ]),
  ),
}));

import { getSubagentTranscript } from '../ipc';
import SubagentCompareModal, { COMPARE_ROW_PREVIEW_LIMIT } from './SubagentCompareModal.svelte';
import SubagentComparePicker from './SubagentComparePicker.svelte';
import compareModalSource from './SubagentCompareModal.svelte?raw';
import statusDotSource from './SubagentStatusDot.svelte?raw';

const readTranscript = vi.mocked(getSubagentTranscript);

const WORKERS: SubagentState[] = [
  {
    subagentId: 'sub-opus',
    depth: 0,
    goal: 'Opus review',
    status: 'completed',
    model: 'anthropic/claude-opus-5-5',
    provider: 'anthropic',
    acceptingSteer: false,
    toolCount: 4,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    durationSeconds: 18,
    summary: 'Opus summary',
    startedAt: 900,
    updatedAt: 1000,
    live: false,
  },
  {
    subagentId: 'sub-gpt',
    depth: 0,
    goal: 'GPT review',
    status: 'completed',
    model: 'openai/gpt-5.4',
    provider: 'openai',
    acceptingSteer: false,
    toolCount: 3,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    durationSeconds: 14,
    summary: 'GPT summary',
    startedAt: 905,
    updatedAt: 1001,
    live: false,
  },
];

const LONG_GOAL =
  'Audit the stream pane for layout regressions across every supported window size, ' +
  'then cross-check the keyboard shortcuts, the focus order and the reduced-motion ' +
  'behaviour against the written interface contract and report each difference found.';

function worker(id: string, overrides: Partial<SubagentState> = {}): SubagentState {
  return { ...WORKERS[0], subagentId: id, goal: `${id} review`, summary: `${id} summary`, ...overrides };
}

const FIVE: SubagentState[] = [
  ...WORKERS,
  worker('sub-long', { goal: LONG_GOAL, durationSeconds: 475 }),
  worker('sub-busy', { status: 'running', durationSeconds: undefined }),
  worker('sub-extra', { model: 'openai/gpt-5.4', provider: 'openai' }),
];

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  gateway.read = null;
  readTranscript.mockClear();
  Reflect.deleteProperty(navigator, 'clipboard');
});

async function settle() {
  flushSync();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  flushSync();
}

async function open(workers: SubagentState[], props: Record<string, unknown> = {}) {
  const onClose = vi.fn();
  mounted = mount(SubagentCompareModal, {
    target: document.body,
    props: {
      agentId: 'agent-alpha',
      sessionId: 'sess-1',
      workers,
      nativeSupported: true,
      onClose,
      ...props,
    },
  });
  await settle();
  return onClose;
}

const paneWorkers = () =>
  Array.from(document.querySelectorAll('[data-compare-pane]')).map((el) =>
    el.getAttribute('data-compare-worker'),
  );
const pickerButtons = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[data-compare-picker-button]'));
const pickerList = () => document.querySelector<HTMLElement>('[data-compare-picker-list]');
const key = (el: Element | Window, k: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
const dialog = () => document.querySelector<HTMLElement>('[data-compare-dialog]')!;
const tab = (id: string) => document.querySelector<HTMLElement>(`[data-compare-tab="${id}"]`)!;
const copyButtons = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[data-compare-copy]'));
const liveText = () => document.querySelector('[data-compare-live]')!.textContent!.trim();
const rowTexts = (pane: number) =>
  Array.from(document.querySelectorAll(`[data-compare-pane="${pane}"] [data-compare-row]`)).map(
    (el) => el.lastElementChild!.textContent,
  );

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
}

/** One worker per status the compare view tells apart. */
const EVERY_STATUS: SubagentState[] = [
  worker('sub-returned'),
  worker('sub-failed', { status: 'failed', model: 'openai/gpt-5.4', provider: 'openai' }),
  worker('sub-stopped', { status: 'interrupted', model: 'grok-4.7', provider: undefined }),
  worker('sub-blocked', { status: 'failed', summary: 'BLOCKED: no approval channel', model: undefined }),
  worker('sub-working', { status: 'running', durationSeconds: undefined, model: 'gemini-4-neon', provider: undefined }),
  worker('sub-queued', { status: 'queued', durationSeconds: undefined }),
];

describe('SubagentCompareModal', () => {
  it('renders two workers side by side and closes on Escape', async () => {
    const onClose = await open(WORKERS);

    expect(paneWorkers()).toEqual(['sub-opus', 'sub-gpt']);
    expect(document.querySelector('[data-compare-answer="0"]')?.textContent).toContain(
      'Detailed answer from sub-opus',
    );
    expect(document.querySelector('[data-compare-answer="1"]')?.textContent).toContain(
      'Detailed answer from sub-gpt',
    );
    const modelIds = Array.from(document.querySelectorAll('[data-model-id]')).map((el) =>
      el.getAttribute('data-model-id'),
    );
    expect(modelIds).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-5.4']);
    // With only two workers there is nothing to add or remove.
    expect(document.querySelector('[data-compare-add]')).toBeNull();
    expect(document.querySelector('[data-compare-remove]')).toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders the final answer as markdown', async () => {
    await open(WORKERS);

    const answer = document.querySelector('[data-compare-answer="0"]')!;
    expect(answer.querySelector('h2')?.textContent).toBe('Verdict');
    expect(answer.querySelector('strong')?.textContent).toBe('sub-opus');
    expect(answer.textContent).not.toContain('##');
    expect(answer.textContent).not.toContain('**');
  });

  it('opens on up to four workers, the requested pair first and finished before working', async () => {
    await open(FIVE, { initialLeftId: 'sub-gpt', initialRightId: 'sub-long' });

    expect(paneWorkers()).toEqual(['sub-gpt', 'sub-long', 'sub-opus', 'sub-extra']);
    expect(document.querySelector('[data-compare-count]')?.textContent).toContain('4 of 5 workers');
    expect(document.querySelector('[data-compare-answer="3"]')?.textContent).toContain(
      'Detailed answer from sub-extra',
    );
  });

  it('shows three columns for three workers', async () => {
    await open(FIVE.slice(0, 3));
    expect(paneWorkers()).toEqual(['sub-opus', 'sub-gpt', 'sub-long']);
  });

  it('adds and removes worker columns, never dropping below two', async () => {
    await open(FIVE);
    const add = document.querySelector<HTMLButtonElement>('[data-compare-add]')!;

    add.click();
    await settle();
    expect(paneWorkers()).toEqual(['sub-opus', 'sub-gpt', 'sub-long', 'sub-extra', 'sub-busy']);
    expect(add.disabled).toBe(true);
    expect(document.querySelector('[data-compare-answer="4"]')?.textContent).toContain(
      'Detailed answer from sub-busy',
    );

    for (let i = 0; i < 3; i += 1) {
      document.querySelector<HTMLButtonElement>('[data-compare-remove]')!.click();
      flushSync();
    }
    expect(paneWorkers()).toEqual(['sub-extra', 'sub-busy']);
    expect(document.querySelector('[data-compare-remove]')).toBeNull();
    expect(add.disabled).toBe(false);
  });

  it('labels workers concisely in a picker that stays inside its column', async () => {
    await open(FIVE);

    expect(document.querySelector('select')).toBeNull();
    const button = pickerButtons()[2];
    expect(button.textContent).toContain('Opus 5.5 · Returned · 7m 55s — Audit the stream pane');
    expect(button.textContent).not.toContain(LONG_GOAL);
    // The whole task stays available as the tooltip.
    expect(button.title).toBe(LONG_GOAL);

    button.click();
    flushSync();
    const list = pickerList()!;
    expect(list.getAttribute('role')).toBe('listbox');
    expect(list.classList).toContain('iris-float');
    expect(list.classList).not.toContain('iris-card');
    expect(list.classList).not.toContain('shadow-xl');
    // The list is anchored to both edges of the button, so it is exactly as wide.
    const pop = list.closest('[data-compare-picker-pop]')!;
    expect(pop.className).toContain('absolute');
    expect(pop.className).toContain('inset-x-0');
    expect(list.closest('[data-compare-pane]')?.getAttribute('data-compare-worker')).toBe('sub-long');

    const options = Array.from(list.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(FIVE.length);
    for (const option of options) {
      expect(option.textContent!.trim().length).toBeLessThanOrEqual(COMPARE_LABEL_MAX);
      expect(option.className).toContain('truncate');
    }
    expect(options[2].getAttribute('aria-selected')).toBe('true');
    expect(options[3].textContent).toContain('Working');
  });

  it('drives the picker from the keyboard and swaps a worker another column shows', async () => {
    const onClose = await open(FIVE);
    const button = pickerButtons()[0];

    key(button, 'ArrowDown');
    flushSync();
    let list = pickerList()!;
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(list);
    const active = () =>
      document.getElementById(list.getAttribute('aria-activedescendant')!)!.getAttribute(
        'data-compare-picker-option',
      );
    expect(active()).toBe('sub-opus');

    key(list, 'End');
    flushSync();
    expect(active()).toBe('sub-extra');
    key(list, 'Home');
    key(list, 'ArrowDown');
    flushSync();
    expect(active()).toBe('sub-gpt');

    // Escape closes the list only, and hands focus back to the button.
    key(list, 'Escape');
    flushSync();
    expect(pickerList()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);

    key(button, 'Enter');
    flushSync();
    list = pickerList()!;
    key(list, 'ArrowDown');
    key(list, 'Enter');
    await settle();
    expect(pickerList()).toBeNull();
    expect(paneWorkers()).toEqual(['sub-gpt', 'sub-opus', 'sub-long', 'sub-extra']);
  });

  it('chooses with a click and closes the picker on a click elsewhere', async () => {
    await open(FIVE);

    pickerButtons()[1].click();
    flushSync();
    document.querySelector<HTMLElement>('[data-compare-picker-option="sub-busy"]')!.click();
    await settle();
    expect(paneWorkers()).toEqual(['sub-opus', 'sub-busy', 'sub-long', 'sub-extra']);

    pickerButtons()[0].click();
    flushSync();
    expect(pickerList()).not.toBeNull();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSync();
    expect(pickerList()).toBeNull();
  });
});

describe('SubagentCompareModal look', () => {
  it('shows the dialog as a floating glass surface on a modal backdrop', async () => {
    await open(WORKERS);

    const backdrop = document.querySelector('[data-subagent-compare-modal]')!;
    expect(backdrop.classList).toContain('iris-modal-backdrop');
    expect(backdrop.classList).not.toContain('iris-compare-backdrop');
    expect(backdrop.classList).not.toContain('bg-black/60');
    expect(backdrop.classList).not.toContain('backdrop-blur-xs');
    expect(dialog().classList).toContain('iris-float');
    expect(dialog().classList).not.toContain('iris-card');
    expect(dialog().classList).not.toContain('rounded-xl');
    expect(dialog().classList).not.toContain('shadow-2xl');
    expect(dialog().getAttribute('role')).toBe('dialog');
    expect(dialog().getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)?.textContent).toBe(
      'Compare workers',
    );
  });

  it('gives every status a tinted pill with a dot and its words', async () => {
    await open(EVERY_STATUS);
    for (let i = 0; i < 2; i += 1) {
      document.querySelector<HTMLButtonElement>('[data-compare-add]')!.click();
      await settle();
    }

    const pills = Object.fromEntries(
      Array.from(document.querySelectorAll<HTMLElement>('[data-compare-status]')).map((pill) => [
        pill.closest('[data-compare-pane]')!.getAttribute('data-compare-worker'),
        {
          state: pill.getAttribute('data-compare-status'),
          text: pill.textContent!.trim(),
          tint: Array.from(pill.classList).find((c) => c.startsWith('iris-tint-')) ?? null,
          dot: pill.querySelector('[data-status-dot]')!.getAttribute('data-status-dot'),
          pulsing: pill.querySelector('[data-status-dot]')!.getAttribute('data-pulsing'),
        },
      ]),
    );
    expect(pills).toEqual({
      'sub-returned': { state: 'returned', text: 'Returned', tint: 'iris-tint-ok', dot: 'ok', pulsing: 'false' },
      'sub-failed': { state: 'failed', text: 'Failed', tint: 'iris-tint-err', dot: 'err', pulsing: 'false' },
      'sub-stopped': { state: 'stopped', text: 'Stopped', tint: 'iris-tint-warn', dot: 'warn', pulsing: 'false' },
      'sub-blocked': { state: 'approval', text: 'Needs approval', tint: 'iris-tint-err', dot: 'err', pulsing: 'false' },
      'sub-working': { state: 'working', text: 'Working', tint: 'iris-tint-accent', dot: 'accent', pulsing: 'true' },
      'sub-queued': { state: 'queued', text: 'Queued', tint: null, dot: 'muted', pulsing: 'false' },
    });
    // The dot is decoration; the words carry the status.
    for (const dot of document.querySelectorAll('[data-status-dot]')) {
      expect(dot.getAttribute('aria-hidden')).toBe('true');
    }
    // Only the working column's logo is orbited.
    const working = Array.from(document.querySelectorAll('[data-compare-head] > div > [data-model-logo]'))
      .filter((logo) => logo.getAttribute('data-working') === 'true')
      .map((logo) => logo.closest('[data-compare-pane]')!.getAttribute('data-compare-worker'));
    expect(working).toEqual(['sub-working']);
  });

  it('stops the pulse of a working dot under reduced motion', () => {
    const reduced = statusDotSource.slice(statusDotSource.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toContain('.iris-worker-dot-pulsing::after');
    expect(reduced).toContain('animation: none');
  });

  it('tints every column header in the colour of its model', async () => {
    await open(EVERY_STATUS);

    const heads = Array.from(document.querySelectorAll<HTMLElement>('[data-compare-head]'));
    expect(heads.map((head) => head.getAttribute('data-model-tint'))).toEqual([
      'claude',
      'openai',
      'grok',
      'accent',
    ]);
    heads.forEach((head) => {
      const id = head.getAttribute('data-model-tint');
      for (const part of ['bg', 'edge', 'ink', 'halo', 'glow']) {
        expect(head.style.getPropertyValue(`--model-tint-${part}`)).toBe(`var(--model-tint-${id}-${part})`);
      }
    });
  });

  it('shows the model logo and a status dot in the header, the picker button and its options', async () => {
    await open(WORKERS);

    const heads = Array.from(document.querySelectorAll('[data-compare-head]'));
    expect(heads.map((head) => head.querySelector('[data-model-logo]')!.getAttribute('data-model-tint'))).toEqual([
      'claude',
      'openai',
    ]);
    expect(heads.every((head) => head.querySelector('[data-compare-status] [data-status-dot]'))).toBe(true);

    const button = pickerButtons()[1];
    expect(button.querySelector('[data-model-logo]')!.getAttribute('data-model-tint')).toBe('openai');
    expect(button.querySelector('[data-status-dot]')!.getAttribute('data-status-dot')).toBe('ok');

    button.click();
    flushSync();
    const options = Array.from(pickerList()!.querySelectorAll('[role="option"]'));
    expect(options.map((o) => o.querySelector('[data-model-logo]')!.getAttribute('data-model-tint'))).toEqual([
      'claude',
      'openai',
    ]);
    expect(options.map((o) => o.querySelector('[data-status-dot]')!.getAttribute('data-status-dot'))).toEqual([
      'ok',
      'ok',
    ]);
  });

  it('shows the run figures as chips', async () => {
    await open([worker('sub-a', { inputTokens: 18_400, outputTokens: 2_200 }), worker('sub-b', { toolCount: 1 })]);

    const chips = (pane: number) =>
      Array.from(document.querySelectorAll(`[data-compare-pane="${pane}"] .iris-compare-chip`)).map((chip) =>
        chip.textContent!.replace(/\s+/g, ' ').trim(),
      );
    expect(chips(0)).toEqual(['Time taken: 18s', '4 tools', '18.4k in · 2.2k out']);
    expect(chips(1)).toEqual(['Time taken: 18s', '1 tool']);
  });
});

describe('SubagentCompareModal copy', () => {
  it('disables Copy while a column has no real output', async () => {
    gateway.read = async (_a, _s, subagentId) => page(subagentId, []);
    await open([
      worker('sub-busy', { status: 'running', summary: undefined }),
      worker('sub-empty', { summary: '  ' }),
      worker('sub-done'),
    ]);

    // Finished workers come first: sub-empty, sub-done, then sub-busy.
    expect(paneWorkers()).toEqual(['sub-empty', 'sub-done', 'sub-busy']);
    expect(document.querySelector('[data-compare-answer="0"]')!.textContent).toContain(
      'No response text recorded.',
    );
    expect(document.querySelector('[data-compare-answer="2"]')!.textContent).toContain('Still working…');
    expect(copyButtons().map((b) => b.disabled)).toEqual([true, false, true]);
    expect(copyButtons()[0].title).toBe('Nothing to copy yet');
  });

  it('names its column and announces a successful copy', async () => {
    const writeText = vi.fn(async () => {});
    stubClipboard(writeText);
    await open(WORKERS);

    const copy = copyButtons()[1];
    expect(copy.getAttribute('aria-label')).toBe('Copy the answer of column 2, GPT-5.4');
    expect(liveText()).toBe('');
    const live = document.querySelector('[data-compare-live]')!;
    expect(live.getAttribute('aria-live')).toBe('polite');

    copy.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith('## Verdict\n\nDetailed answer from **sub-gpt**');
    expect(copy.textContent!.trim()).toBe('Copied');
    expect(liveText()).toBe('Copied the answer of column 2, GPT-5.4.');
  });

  it('shows and announces a copy the clipboard refused', async () => {
    stubClipboard(async () => {
      throw new Error('denied');
    });
    await open(WORKERS);

    const copy = copyButtons()[0];
    copy.click();
    await settle();
    expect(copy.textContent!.trim()).toBe('Copy failed');
    expect(copy.getAttribute('data-copy-state')).toBe('failed');
    expect(liveText()).toContain('Could not copy the answer of column 1, Opus 5.5.');
  });

  it('reports a failed copy when there is no clipboard at all', async () => {
    await open(WORKERS);

    copyButtons()[0].click();
    await settle();
    expect(copyButtons()[0].textContent!.trim()).toBe('Copy failed');
  });
});

describe('SubagentCompareModal keyboard', () => {
  it('takes focus on opening, keeps Tab inside and gives focus back on closing', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    await open(WORKERS);

    expect(document.activeElement).toBe(dialog());

    const first = tab('answer');
    const scrollers = document.querySelectorAll<HTMLElement>('[data-compare-scroll]');
    const last = scrollers[scrollers.length - 1];

    // From the dialog itself, Shift+Tab goes to the last stop.
    key(window, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(last);
    key(window, 'Tab');
    expect(document.activeElement).toBe(first);
    key(window, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(last);

    // In the middle the browser moves the focus; the dialog leaves the key alone.
    const close = document.querySelector<HTMLElement>('[data-compare-close]')!;
    close.focus();
    const middle = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    window.dispatchEvent(middle);
    expect(middle.defaultPrevented).toBe(false);

    // Focus that ended up on the page comes back in.
    close.blur();
    expect(document.activeElement).toBe(document.body);
    key(window, 'Tab');
    expect(document.activeElement).toBe(first);

    unmount(mounted!);
    mounted = null;
    expect(document.activeElement).toBe(opener);
  });

  it('leaves Escape and Tab to a surface opened above the dialog', async () => {
    const onClose = await open(WORKERS);
    const above = document.createElement('button');
    document.body.append(above);
    above.focus();

    key(window, 'Escape');
    key(window, 'Tab');
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(above);
  });

  it('switches the view with the arrow keys, Home and End', async () => {
    await open(WORKERS);
    const state = () =>
      (['answer', 'transcript'] as const).map((id) => [
        tab(id).getAttribute('aria-selected'),
        tab(id).tabIndex,
      ]);

    expect(tab('answer').getAttribute('role')).toBe('tab');
    expect(state()).toEqual([
      ['true', 0],
      ['false', -1],
    ]);

    tab('answer').focus();
    key(tab('answer'), 'ArrowRight');
    flushSync();
    expect(state()).toEqual([
      ['false', -1],
      ['true', 0],
    ]);
    expect(document.activeElement).toBe(tab('transcript'));
    expect(document.querySelector('[data-compare-row]')).not.toBeNull();
    expect(document.querySelector('[data-compare-grid]')!.getAttribute('aria-labelledby')).toBe(
      tab('transcript').id,
    );

    // The ends wrap.
    key(tab('transcript'), 'ArrowRight');
    flushSync();
    expect(document.activeElement).toBe(tab('answer'));
    key(tab('answer'), 'ArrowLeft');
    flushSync();
    expect(document.activeElement).toBe(tab('transcript'));
    key(tab('transcript'), 'Home');
    flushSync();
    expect(document.activeElement).toBe(tab('answer'));
    key(tab('answer'), 'End');
    flushSync();
    expect(document.activeElement).toBe(tab('transcript'));
    expect(tab('transcript').getAttribute('aria-selected')).toBe('true');
  });
});

describe('SubagentCompareModal transcript', () => {
  const row = (id: number, role: string, content: string) => ({ id, role, content });

  it('loads earlier pages on demand, oldest first', async () => {
    gateway.read = async (_a, _s, subagentId, _limit, cursor) => {
      if (cursor === 'page-1') return page(subagentId, [row(1, 'user', 'task'), row(2, 'assistant', 'step 1')]);
      if (cursor === 'page-2') {
        return page(subagentId, [row(3, 'assistant', 'step 2'), row(4, 'assistant', 'step 3')], 'page-1');
      }
      return page(subagentId, [row(4, 'assistant', 'step 3'), row(5, 'assistant', 'answer')], 'page-2');
    };
    await open(WORKERS);
    tab('transcript').click();
    flushSync();

    expect(readTranscript).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-opus', 200, null);
    expect(rowTexts(0)).toEqual(['step 3', 'answer']);
    const earlier = () =>
      document.querySelector<HTMLButtonElement>('[data-compare-pane="0"] [data-compare-earlier]');
    expect(earlier()!.getAttribute('aria-label')).toBe('Load earlier messages of column 1, Opus 5.5');

    earlier()!.click();
    await settle();
    expect(readTranscript).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'sub-opus', 200, 'page-2');
    // A row both pages hold is shown once.
    expect(rowTexts(0)).toEqual(['step 2', 'step 3', 'answer']);

    earlier()!.click();
    await settle();
    expect(rowTexts(0)).toEqual(['task', 'step 1', 'step 2', 'step 3', 'answer']);
    // The start is reached: nothing more to load, and focus stays in the column.
    expect(earlier()).toBeNull();
    expect(document.activeElement).toBe(document.querySelector('[data-compare-pane="0"] [data-compare-scroll]'));
    // The other column kept its own place.
    expect(rowTexts(1)).toEqual(['step 3', 'answer']);
    expect(document.querySelector('[data-compare-pane="1"] [data-compare-earlier]')).not.toBeNull();
  });

  it('offers no Load earlier when the first page is the whole transcript', async () => {
    await open(WORKERS);
    tab('transcript').click();
    flushSync();
    expect(document.querySelector('[data-compare-row]')).not.toBeNull();
    expect(document.querySelector('[data-compare-earlier]')).toBeNull();
  });

  it('says so when an earlier page cannot be read, and lets the reader try again', async () => {
    let failing = true;
    gateway.read = async (_a, _s, subagentId, _limit, cursor) => {
      if (!cursor) return page(subagentId, [row(2, 'assistant', 'answer')], 'page-1');
      if (failing) throw new Error('The gateway is not answering');
      return page(subagentId, [row(1, 'user', 'task')]);
    };
    await open(WORKERS);
    tab('transcript').click();
    flushSync();

    const earlier = () =>
      document.querySelector<HTMLButtonElement>('[data-compare-pane="0"] [data-compare-earlier]');
    earlier()!.click();
    await settle();
    const error = document.querySelector('[data-compare-earlier-error]')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('Could not load earlier messages');
    expect(rowTexts(0)).toEqual(['answer']);

    failing = false;
    earlier()!.click();
    await settle();
    expect(document.querySelector('[data-compare-pane="0"] [data-compare-earlier-error]')).toBeNull();
    expect(rowTexts(0)).toEqual(['task', 'answer']);
  });

  it('offers Load earlier for a worker whose first read was empty and that finished with a long run', async () => {
    // Compare opened while the worker had stored nothing yet.
    gateway.read = async (_a, _s, subagentId) => page(subagentId, []);
    const props = $state({
      agentId: 'agent-alpha',
      sessionId: 'sess-1',
      workers: [worker('sub-a', { status: 'running' }), worker('sub-b')],
      nativeSupported: true,
      onClose: () => {},
    });
    mounted = mount(SubagentCompareModal, { target: document.body, props });
    await settle();
    await settle();
    tab('transcript').click();
    flushSync();
    const earlier = () => document.querySelector('[data-compare-worker="sub-a"] [data-compare-earlier]');
    expect(earlier()).toBeNull();

    // It finishes with more than one page: the newest page comes with a cursor.
    gateway.read = async (_a, _s, subagentId, _limit, cursor) =>
      cursor
        ? page(subagentId, [{ id: 1, role: 'user', content: 'task' }])
        : page(subagentId, [{ id: 2, role: 'assistant', content: 'answer' }], 'page-1');
    props.workers = [worker('sub-a', { status: 'completed' }), props.workers[1]];
    await settle();
    await settle();
    expect(earlier()).not.toBeNull();
  });

  it('asks once for a transcript the gateway does not have, and again when the worker finishes', async () => {
    gateway.read = async (_a, _s, subagentId) => ({ ...page(subagentId, []), available: false });
    const props = $state({
      agentId: 'agent-alpha',
      sessionId: 'sess-1',
      workers: [worker('sub-a', { status: 'running' }), worker('sub-b')],
      nativeSupported: true,
      onClose: () => {},
    });
    mounted = mount(SubagentCompareModal, { target: document.body, props });
    await settle();
    await settle();

    expect(readTranscript).toHaveBeenCalledTimes(2);
    // Without a transcript the column shows the worker's summary.
    expect(document.querySelector('[data-compare-worker="sub-b"] [data-compare-answer]')!.textContent).toContain(
      'sub-b summary',
    );

    gateway.read = null;
    props.workers = [worker('sub-a', { status: 'completed' }), props.workers[1]];
    await settle();
    expect(readTranscript).toHaveBeenCalledTimes(3);
    expect(readTranscript).toHaveBeenLastCalledWith('agent-alpha', 'sess-1', 'sub-a', 200, null);
    expect(document.querySelector(`[data-compare-worker="sub-a"] [data-compare-answer]`)!.textContent).toContain(
      'Detailed answer from sub-a',
    );
  });

  it('renders rows up to the preview limit verbatim with no toggle button', async () => {
    const exact = 'x'.repeat(COMPARE_ROW_PREVIEW_LIMIT);
    gateway.read = async (_a, _s, subagentId) =>
      page(subagentId, [
        row(1, 'user', 'Short prompt'),
        row(2, 'tool', exact),
        row(3, 'assistant', 'Done'),
      ]);
    await open(WORKERS);
    tab('transcript').click();
    flushSync();

    expect(document.querySelectorAll('[data-compare-row-toggle]')).toHaveLength(0);
    expect(rowTexts(0)).toEqual(['Short prompt', exact, 'Done']);
  });

  it('collapses oversized rows behind an accessible toggle scoped per worker and resets on tab/session switch', async () => {
    const giant = 'line-of-tool-output\n'.repeat(2_200); // 44,000 chars
    gateway.read = async (_a, _s, subagentId) =>
      page(subagentId, [
        row(1, 'user', 'Check files'),
        row(2, 'tool', `${subagentId}:${giant}`),
        row(3, 'assistant', 'Final verdict'),
      ]);
    const props = $state({
      agentId: 'agent-alpha',
      sessionId: 'sess-1',
      workers: WORKERS,
      nativeSupported: true,
      onClose: () => {},
    });
    mounted = mount(SubagentCompareModal, { target: document.body, props });
    await settle();
    tab('transcript').click();
    flushSync();

    const pane0Row = document.querySelectorAll('[data-compare-pane="0"] [data-compare-row]')[1];
    const pane1Row = document.querySelectorAll('[data-compare-pane="1"] [data-compare-row]')[1];
    const body0 = () => pane0Row.querySelector('[data-compare-row-body]')!.textContent!;
    const body1 = () => pane1Row.querySelector('[data-compare-row-body]')!.textContent!;
    const toggle0 = () => pane0Row.querySelector<HTMLButtonElement>('[data-compare-row-toggle]')!;
    const toggle1 = () => pane1Row.querySelector<HTMLButtonElement>('[data-compare-row-toggle]')!;

    // Count-based regression guard: collapsed DOM text stays bounded near COMPARE_ROW_PREVIEW_LIMIT.
    expect(body0().length).toBeLessThanOrEqual(COMPARE_ROW_PREVIEW_LIMIT + 1);
    expect(body0().endsWith('…')).toBe(true);
    expect(toggle0().getAttribute('aria-expanded')).toBe('false');
    expect(toggle0().textContent).toContain('Show full message (43 KB)');

    // Expanding column 1 reveals exact full text without affecting column 2.
    toggle0().click();
    flushSync();
    expect(body0()).toBe(`sub-opus:${giant}`);
    expect(toggle0().getAttribute('aria-expanded')).toBe('true');
    expect(toggle0().textContent?.trim()).toBe('Collapse');
    expect(body1().length).toBeLessThanOrEqual(COMPARE_ROW_PREVIEW_LIMIT + 1);
    expect(toggle1().getAttribute('aria-expanded')).toBe('false');

    // Clicking Collapse restores the bounded preview.
    toggle0().click();
    flushSync();
    expect(body0().length).toBeLessThanOrEqual(COMPARE_ROW_PREVIEW_LIMIT + 1);
    expect(toggle0().getAttribute('aria-expanded')).toBe('false');

    // Switching tabs clears expanded state cleanly.
    toggle0().click();
    flushSync();
    expect(toggle0().getAttribute('aria-expanded')).toBe('true');
    tab('answer').click();
    flushSync();
    tab('transcript').click();
    flushSync();
    const reopenedToggle0 = document.querySelectorAll(
      '[data-compare-pane="0"] [data-compare-row]',
    )[1].querySelector<HTMLButtonElement>('[data-compare-row-toggle]')!;
    expect(reopenedToggle0.getAttribute('aria-expanded')).toBe('false');

    // Switching sessionId while mounted also resets expanded state.
    reopenedToggle0.click();
    flushSync();
    expect(reopenedToggle0.getAttribute('aria-expanded')).toBe('true');
    props.sessionId = 'sess-2';
    flushSync();
    expect(reopenedToggle0.getAttribute('aria-expanded')).toBe('false');
  });

  it('truncates oversized rows safely on UTF-16 surrogate-pair boundaries', async () => {
    const rocket = String.fromCodePoint(0x1f680);
    const straddling = 'a'.repeat(COMPARE_ROW_PREVIEW_LIMIT - 1) + rocket + 'b'.repeat(200);
    const aligned = 'c'.repeat(COMPARE_ROW_PREVIEW_LIMIT - 2) + rocket + 'd'.repeat(200);
    gateway.read = async (_a, _s, subagentId) =>
      page(subagentId, [row(1, 'tool', straddling), row(2, 'tool', aligned)]);
    await open(WORKERS);
    tab('transcript').click();
    flushSync();

    const rows = document.querySelectorAll('[data-compare-pane="0"] [data-compare-row]');
    const hasLoneSurrogate = (s: string) =>
      /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));

    const preview0 = rows[0].querySelector('[data-compare-row-body]')!.textContent!;
    expect(hasLoneSurrogate(preview0)).toBe(false);
    expect(preview0).toBe(`${'a'.repeat(COMPARE_ROW_PREVIEW_LIMIT - 1)}…`);

    const preview1 = rows[1].querySelector('[data-compare-row-body]')!.textContent!;
    expect(hasLoneSurrogate(preview1)).toBe(false);
    expect(preview1).toBe(`${'c'.repeat(COMPARE_ROW_PREVIEW_LIMIT - 2)}${rocket}…`);

    // Expanding restores the full string including the emoji.
    rows[0].querySelector<HTMLButtonElement>('[data-compare-row-toggle]')!.click();
    flushSync();
    expect(rows[0].querySelector('[data-compare-row-body]')!.textContent).toBe(straddling);
  });

  it('keeps content-visibility:auto and layout containment on transcript rows', () => {
    expect(compareModalSource).toMatch(/\[data-compare-row\]\s*\{[^}]*content-visibility:\s*auto;/);
    expect(compareModalSource).toMatch(
      /\[data-compare-row\]\s*\{[^}]*contain-intrinsic-block-size:\s*auto\s+120px;/,
    );
    expect(compareModalSource).toMatch(/\[data-compare-scroll\]\s*\{[^}]*contain:\s*layout\s+style;/);
  });
});

describe('SubagentComparePicker', () => {
  const option = (id: string) => ({ id, label: `${id} label` });

  it('keeps the highlight on an option when the list shrinks while it is open', () => {
    const props = $state({
      options: ['a', 'b', 'c', 'd'].map(option),
      selectedId: 'a',
      label: 'Worker in column 1',
      onSelect: vi.fn(),
    });
    mounted = mount(SubagentComparePicker, { target: document.body, props });
    flushSync();

    pickerButtons()[0].click();
    flushSync();
    key(pickerList()!, 'End');
    flushSync();
    const active = () => pickerList()!.getAttribute('aria-activedescendant');
    expect(document.getElementById(active()!)?.getAttribute('data-compare-picker-option')).toBe('d');

    props.options = ['a', 'b'].map(option);
    flushSync();
    expect(document.getElementById(active()!)?.getAttribute('data-compare-picker-option')).toBe('b');
    key(pickerList()!, 'Enter');
    flushSync();
    expect(props.onSelect).toHaveBeenCalledWith('b');

    // A list left with nothing to offer closes.
    pickerButtons()[0].click();
    flushSync();
    expect(pickerList()).not.toBeNull();
    props.options = [];
    flushSync();
    expect(pickerList()).toBeNull();
  });
});

describe('compare helpers', () => {
  it('reads a worker blocked on an approval as needing approval, in red', () => {
    expect(compareStatus(worker('x', { status: 'running', summary: 'approval_blocked' }))).toEqual({
      state: 'approval',
      label: 'Needs approval',
      tone: 'err',
      pulsing: false,
    });
    expect(compareStatus(worker('x', { status: 'running' }))).toMatchObject({ tone: 'accent', pulsing: true });
    expect(compareWorkerLabel(worker('x', { summary: 'BLOCKED: no approval channel' }))).toContain(
      '· Needs approval ·',
    );
  });

  it('caps a label at the limit whatever the length of the task', () => {
    const label = compareWorkerLabel(FIVE[2]);
    expect(label.length).toBeLessThanOrEqual(COMPARE_LABEL_MAX);
    expect(label.endsWith('…')).toBe(true);
    expect(compareWorkerLabel(WORKERS[1])).toBe('GPT-5.4 · Returned · 14s — GPT review');
    expect(compareWorkerLabel(worker('sub-plain', { model: undefined }))).toBe(
      'Returned · 18s — sub-plain review',
    );
  });

  it('ignores unknown and repeated preferred workers when choosing columns', () => {
    expect(pickCompareColumns(FIVE, ['missing', 'sub-long', 'sub-long', null])).toEqual([
      'sub-long',
      'sub-opus',
      'sub-gpt',
      'sub-extra',
    ]);
    expect(pickCompareColumns(WORKERS, [], 4)).toEqual(['sub-opus', 'sub-gpt']);
  });
});
