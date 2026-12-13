// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { SubagentState } from '../subagents';
import { COMPARE_LABEL_MAX, compareWorkerLabel, pickCompareColumns } from '../subagentCompare';

vi.mock('../ipc', () => ({
  getSubagentTranscript: vi.fn(async (_agentId: string, _sessionId: string, subagentId: string) => ({
    supported: true,
    subagentId,
    childSessionId: `child-${subagentId}`,
    available: true,
    running: false,
    nextCursor: null,
    messages: [
      { role: 'user', content: 'Review the design' },
      { role: 'assistant', content: `## Verdict\n\nDetailed answer from **${subagentId}**` },
    ],
  })),
}));

import SubagentCompareModal from './SubagentCompareModal.svelte';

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
const key = (el: Element, k: string) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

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
    // The list is anchored to both edges of the button, so it is exactly as wide.
    expect(list.className).toContain('absolute');
    expect(list.className).toContain('inset-x-0');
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

describe('compare helpers', () => {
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
