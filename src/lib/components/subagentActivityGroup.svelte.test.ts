// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSubagentRoster } from '../subagents';
import SubagentActivityGroup from './SubagentActivityGroup.svelte';

let mounted: Record<string, unknown> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
});

describe('SubagentActivityGroup', () => {
  it('renders a quiet inline group with actual model badges and click-through inspect', () => {
    const onInspect = vi.fn();
    const roster: SessionSubagentRoster = {
      supported: true,
      items: [
        {
          subagentId: 'sub-a',
          delegationId: 'del-1',
          depth: 0,
          goal: 'Audit transport reconnect logic',
          model: 'anthropic/claude-opus-5-5',
          provider: 'anthropic',
          status: 'running',
          live: true,
          acceptingSteer: true,
          toolCount: 4,
          lastTool: 'read_file',
          lastToolPreview: 'src-tauri/src/session_link.rs',
          recentTools: [],
          filesRead: [],
          filesWritten: [],
          startedAt: Date.now() - 8000,
          updatedAt: Date.now(),
        },
        {
          subagentId: 'sub-b',
          delegationId: 'del-1',
          depth: 0,
          goal: 'Check test coverage',
          model: 'openai/gpt-5.4',
          status: 'completed',
          live: false,
          acceptingSteer: false,
          toolCount: 2,
          recentTools: [],
          filesRead: [],
          filesWritten: [],
          summary: 'Coverage looks solid across 14 suites.',
          durationSeconds: 12,
          startedAt: Date.now() - 15000,
          endedAt: Date.now() - 3000,
          updatedAt: Date.now() - 3000,
        },
      ],
    };

    mounted = mount(SubagentActivityGroup, {
      target: document.body,
      props: { roster, onInspect },
    });
    flushSync();

    expect(document.body.textContent).toContain('2 workers · 1 working · 1 returned');
    const modelNodes = Array.from(document.querySelectorAll('[data-model-id]')).map((el) =>
      el.getAttribute('data-model-id'),
    );
    expect(modelNodes).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-5.4']);
    expect(document.body.textContent).toContain('read_file: src-tauri/src/session_link.rs');

    const row = document.querySelector<HTMLButtonElement>('[data-subagent-row="sub-b"]');
    expect(row).not.toBeNull();
    row!.click();
    expect(onInspect).toHaveBeenCalledWith('sub-b');
  });

  it('surfaces approval-blocked failures as Needs attention even when no worker is running', () => {
    const roster: SessionSubagentRoster = {
      supported: true,
      items: [
        {
          subagentId: 'sub-err',
          depth: 0,
          goal: 'Run destructive cleanup',
          status: 'failed',
          live: false,
          acceptingSteer: false,
          toolCount: 1,
          recentTools: [],
          filesRead: [],
          filesWritten: [],
          summary: 'BLOCKED: no approval channel',
          startedAt: Date.now() - 5000,
          updatedAt: Date.now(),
        },
      ],
    };

    mounted = mount(SubagentActivityGroup, {
      target: document.body,
      props: { roster, onInspect: vi.fn() },
    });
    flushSync();

    expect(document.body.textContent).toContain('Needs attention');
    expect(document.body.textContent).toContain('Blocked on approval');
  });
});
