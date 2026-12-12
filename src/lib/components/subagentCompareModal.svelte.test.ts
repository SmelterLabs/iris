// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { SubagentState } from '../subagents';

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
      { role: 'assistant', content: `Detailed answer from ${subagentId}` },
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

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
});

describe('SubagentCompareModal', () => {
  it('renders two workers side by side and closes on Escape', async () => {
    const onClose = vi.fn();
    mounted = mount(SubagentCompareModal, {
      target: document.body,
      props: {
        agentId: 'agent-alpha',
        sessionId: 'sess-1',
        workers: WORKERS,
        nativeSupported: true,
        onClose,
      },
    });
    flushSync();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    expect(document.querySelector('[data-compare-answer="left"]')?.textContent).toContain(
      'Detailed answer from sub-opus',
    );
    expect(document.querySelector('[data-compare-answer="right"]')?.textContent).toContain(
      'Detailed answer from sub-gpt',
    );
    const modelIds = Array.from(document.querySelectorAll('[data-model-id]')).map((el) =>
      el.getAttribute('data-model-id'),
    );
    expect(modelIds).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-5.4']);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
