// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityItem } from '../transcript';
import { railRequests } from '../railRequests.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SubagentApi, SubagentState } from '../subagents';
import ActivityLine from './ActivityLine.svelte';
import AgentsTab from './AgentsTab.svelte';
import ChangesTab, { _resetChangesScopeForTest } from './ChangesTab.svelte';
import ToolStepDetail from './ToolStepDetail.svelte';

let mounted: Record<string, unknown>[] = [];

function mountEl<T extends Record<string, unknown>>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  component: any,
  props: T,
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const inst = mount(component, { target, props });
  mounted.push(inst);
  flushSync();
  return target;
}

afterEach(() => {
  for (const inst of mounted) unmount(inst);
  mounted = [];
  document.body.innerHTML = '';
  railRequests.clear();
  subagentInspection.clear();
  _resetChangesScopeForTest();
});

describe('ToolStepDetail', () => {
  it('renders a patch step through DiffView with signs, Open file, conditional See in Changes, and raw toggle', () => {
    const onOpenFile = vi.fn();
    const onSeeInChanges = vi.fn();
    const root = mountEl(ToolStepDetail, {
      name: 'patch',
      state: 'done',
      args: JSON.stringify({
        mode: 'replace',
        path: 'src/theme.ts',
        old_string: "export const theme = { mode: 'light' };",
        new_string: "export type ThemeChoice = 'system' | 'light' | 'dark';",
      }),
      result: JSON.stringify({ ok: true, path: 'src/theme.ts' }),
      onOpenFile,
      onSeeInChanges,
      isFileInChanges: (p: string) => p === 'src/theme.ts',
    });

    // Reuses DiffView.svelte with sign markers and diff classes.
    expect(root.querySelector('[data-artifact-view="diff"]')).not.toBeNull();
    const removed = root.querySelector('.iris-diff-removed')!;
    const added = root.querySelector('.iris-diff-added')!;
    expect(removed.querySelector('.iris-diff-sign')?.textContent).toBe('−');
    expect(removed.querySelector('.iris-diff-text')?.textContent).toContain("mode: 'light'");
    expect(added.querySelector('.iris-diff-sign')?.textContent).toBe('+');
    expect(added.querySelector('.iris-diff-text')?.textContent).toContain('ThemeChoice');

    // Offers Open file and See in Changes because the file is in the chat's changes.
    const openBtn = root.querySelector<HTMLButtonElement>('[data-step-open-file="src/theme.ts"]')!;
    const changesBtn = root.querySelector<HTMLButtonElement>('[data-step-see-changes="src/theme.ts"]')!;
    expect(openBtn.textContent?.trim()).toBe('Open file');
    expect(changesBtn.textContent?.trim()).toBe('See in Changes');
    openBtn.click();
    changesBtn.click();
    expect(onOpenFile).toHaveBeenCalledWith('src/theme.ts');
    expect(onSeeInChanges).toHaveBeenCalledWith('src/theme.ts');

    // Raw JSON is hidden behind one small "Show raw data" control.
    expect(root.querySelector('[data-step-raw]')).toBeNull();
    const rawToggle = root.querySelector<HTMLButtonElement>('[data-step-raw-toggle]')!;
    expect(rawToggle.textContent?.trim()).toBe('Show raw data');
    expect(rawToggle.getAttribute('aria-expanded')).toBe('false');
    rawToggle.click();
    flushSync();
    expect(rawToggle.textContent?.trim()).toBe('Hide raw data');
    expect(rawToggle.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('[data-step-raw]')?.textContent).toContain('"old_string"');
  });

  it('hides See in Changes when the file is not in the chat changes list', () => {
    const root = mountEl(ToolStepDetail, {
      name: 'read_file',
      state: 'done',
      args: JSON.stringify({ path: 'README.md' }),
      result: JSON.stringify({ content: '1|# Demo' }),
      onOpenFile: vi.fn(),
      onSeeInChanges: vi.fn(),
      isFileInChanges: () => false,
    });

    expect(root.querySelector('[data-step-open-file="README.md"]')).not.toBeNull();
    expect(root.querySelector('[data-step-see-changes]')).toBeNull();
  });

  it('labels running and unrecorded edits as unconfirmed requested changes instead of done', () => {
    const runningRoot = mountEl(ToolStepDetail, {
      name: 'patch',
      state: 'running',
      args: JSON.stringify({
        path: 'src/theme.ts',
        old_string: 'light',
        new_string: 'dark',
      }),
      result: null,
    });
    expect(runningRoot.querySelector('[data-step-action-badge]')?.textContent?.trim()).toBe('Not finished');
    expect(runningRoot.querySelector('[data-step-pending-diff]')?.textContent).toContain('Requested change');
    expect(runningRoot.querySelector('[data-step-pending-diff]')?.textContent).toContain('still running');

    const unknownRoot = mountEl(ToolStepDetail, {
      name: 'write_file',
      state: 'unknown',
      args: JSON.stringify({ path: 'src/theme.ts', content: 'export const x = 1;\n' }),
      result: null,
    });
    expect(unknownRoot.querySelector('[data-step-action-badge]')?.textContent?.trim()).toBe('Result unknown');
    expect(unknownRoot.querySelector('[data-step-pending-diff]')?.textContent).toContain('Requested change');
    expect(unknownRoot.querySelector('[data-step-pending-diff]')?.textContent).toContain('no result was recorded');
  });

  it('uses Written for write_file unless the result reports creation, and hides file actions when path is unknown', () => {
    const writtenRoot = mountEl(ToolStepDetail, {
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/theme.ts', content: 'export const x = 1;\n' }),
      result: JSON.stringify({ bytes_written: 20 }),
      onOpenFile: vi.fn(),
    });
    expect(writtenRoot.querySelector('[data-step-action-badge]')?.textContent?.trim()).toBe('Written');
    expect(writtenRoot.querySelector('[data-step-open-file="src/theme.ts"]')).not.toBeNull();

    const createdRoot = mountEl(ToolStepDetail, {
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/brand-new.ts', content: 'export const y = 1;\n' }),
      result: JSON.stringify({ created: true, bytes_written: 20 }),
    });
    expect(createdRoot.querySelector('[data-step-action-badge]')?.textContent?.trim()).toBe('New file');

    const liveRoot = mountEl(ToolStepDetail, {
      name: 'write_file',
      state: 'done',
      args: 'src/app.ts',
      result: null,
      onOpenFile: vi.fn(),
      onSeeInChanges: vi.fn(),
      isFileInChanges: (p: string) => p === 'src/app.ts',
    });
    expect(liveRoot.querySelector('.iris-step-file-path')?.textContent).toContain('src/app.ts');
    expect(liveRoot.querySelector('[data-step-open-file="src/app.ts"]')).not.toBeNull();
    expect(liveRoot.querySelector('[data-step-see-changes="src/app.ts"]')).not.toBeNull();

    const unknownPathRoot = mountEl(ToolStepDetail, {
      name: 'write_file',
      state: 'done',
      args: null,
      summary: '',
      result: null,
      onOpenFile: vi.fn(),
    });
    expect(unknownPathRoot.querySelector('.iris-step-file-path')).toBeNull();
    expect(unknownPathRoot.querySelector('[data-step-open-file]')).toBeNull();
    expect(unknownPathRoot.textContent).not.toContain('Open file');
  });

  it('renders file content strictly as text, never as HTML', () => {
    const payload = '<script>window.__xss=1</script><img src="x" onerror="window.__xss=2">';
    const root = mountEl(ToolStepDetail, {
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/page.html', content: payload }),
      result: JSON.stringify({ bytes_written: payload.length }),
    });

    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('.iris-diff-text')?.textContent).toBe(payload);
  });

  it('shows a refused or failed edit clearly as not made with no applied diff', () => {
    const root = mountEl(ToolStepDetail, {
      name: 'patch',
      state: 'error',
      args: JSON.stringify({ path: 'src/theme.ts', old_string: 'a', new_string: 'b' }),
      result: JSON.stringify({ success: false, error: 'Permission denied by user' }),
    });

    expect(root.querySelector('[data-step-not-made]')?.textContent).toContain('Change refused — not made');
    expect(root.querySelector('[data-step-not-made]')?.textContent).toContain('Permission denied by user');
    expect(root.querySelector('[data-step-diff-view]')).toBeNull();
    expect(root.querySelector('[data-step-action-badge]')?.textContent?.trim()).toBe('Not made');
  });

  it('renders command, search, and unknown tools plainly', () => {
    const cmdRoot = mountEl(ToolStepDetail, {
      name: 'terminal',
      state: 'done',
      args: JSON.stringify({ command: 'echo hello' }),
      result: JSON.stringify({ exit_code: 0, output: 'hello' }),
    });
    expect(cmdRoot.querySelector('[data-step-command]')?.textContent).toContain('echo hello');
    expect(cmdRoot.querySelector('[data-step-output]')?.textContent).toContain('hello');

    const unknownRoot = mountEl(ToolStepDetail, {
      name: 'custom_lookup',
      state: 'done',
      args: JSON.stringify({ topic: 'theme', limit: 5 }),
      result: JSON.stringify({ output: 'ok' }),
    });
    expect(unknownRoot.querySelector('[data-step-kv]')?.textContent).toContain('topic');
    expect(unknownRoot.querySelector('[data-step-kv]')?.textContent).toContain('theme');
    expect(unknownRoot.querySelector('[data-step-output]')?.textContent).toContain('ok');
  });
});

describe('ActivityLine lazy mounting', () => {
  it('does not mount or parse ToolStepDetail until the line is expanded', () => {
    const item: ActivityItem = {
      kind: 'tool',
      id: 't1',
      name: 'patch',
      summary: 'src/theme.ts',
      state: 'done',
      durationSec: 0.4,
      args: JSON.stringify({ path: 'src/theme.ts', old_string: 'old()', new_string: 'new()' }),
      result: JSON.stringify({ ok: true }),
    };

    const props = $state({ item, expanded: false, onToggle: () => {} });
    const root = mountEl(ActivityLine, props);
    expect(root.querySelector('[data-tool-step-detail]')).toBeNull();
    expect(root.querySelector('[data-artifact-view="diff"]')).toBeNull();

    props.expanded = true;
    flushSync();
    expect(root.querySelector('[data-tool-step-detail]')).not.toBeNull();
    expect(root.querySelector('[data-artifact-view="diff"]')).not.toBeNull();
  });
});

describe('SubagentStreamPane uses the same ToolStepDetail view', () => {
  it('renders a sub-agent patch step with DiffView, Open file, See in Changes, and raw toggle', async () => {
    const openRailTab = vi.fn();
    const api: SubagentApi = {
      getTail: vi.fn(async () => ({ subagentId: 'sub-1', available: true, text: '', truncated: false })),
      getTranscript: vi.fn(async () => ({
        sessionId: 'sess-1',
        subagentId: 'sub-1',
        childSessionId: 'child-1',
        available: true,
        running: false,
        nextCursor: null,
        messages: [
          { id: 1, role: 'user', content: 'Update the theme token', timestamp: 100 },
          {
            id: 2,
            role: 'assistant',
            content: '',
            timestamp: 101,
            tool_calls: [
              {
                id: 'call-patch',
                function: {
                  name: 'patch',
                  arguments: JSON.stringify({
                    mode: 'replace',
                    path: 'src/theme.ts',
                    old_string: 'const mode = "light";',
                    new_string: 'const mode = "dark";',
                  }),
                },
              },
            ],
          },
          { id: 3, role: 'tool', tool_call_id: 'call-patch', content: '{"ok":true}', timestamp: 102 },
          { id: 4, role: 'assistant', content: 'Done.', timestamp: 103 },
        ],
      })),
      steer: vi.fn(async () => ({ status: 'queued', subagentId: 'sub-1', text: '' })),
      continue: vi.fn(async () => ({ status: 'dispatched', subagentId: 'sub-1', delegationId: 'd2', text: '' })),
      stop: vi.fn(async () => ({ found: true, subagentId: 'sub-1' })),
    };

    const worker: SubagentState = {
      subagentId: 'sub-1',
      delegationId: 'del-1',
      depth: 0,
      goal: 'Update theme token',
      model: 'claude-fable-5-2',
      status: 'completed',
      live: false,
      acceptingSteer: false,
      toolCount: 1,
      recentTools: [],
      filesRead: [],
      filesWritten: ['src/theme.ts'],
      startedAt: 1000,
      updatedAt: 2000,
      endedAt: 2000,
    };

    subagentInspection.select('sub-1');
    const root = mountEl(AgentsTab, {
      active: true,
      api,
      context: {
        session: {
          id: 'sess-1',
          agentId: 'agent-alpha',
          hostId: 'host-local',
          cwd: '/workspace/demo-app',
        },
        subagents: { supported: true, items: [worker] },
        sessionHistoryFiles: {
          sessionKey: 'agent-alpha:sess-1',
          files: [
            {
              rawPath: 'src/theme.ts',
              oldRawPath: null,
              action: 'edited',
              editCount: 1,
              lastOrder: 1,
              inProgress: false,
            },
          ],
          callIds: new Set(['c0']),
        },
        openRailTab,
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    const toggle = root.querySelector<HTMLButtonElement>('[data-stream-step-toggle]')!;
    toggle.click();
    flushSync();

    const detail = root.querySelector('[data-stream-step-detail]')!;
    expect(detail.querySelector('[data-tool-step-detail]')).not.toBeNull();
    expect(detail.querySelector('[data-artifact-view="diff"]')).not.toBeNull();
    expect(detail.querySelector('.iris-diff-removed .iris-diff-text')?.textContent).toBe('const mode = "light";');
    expect(detail.querySelector('.iris-diff-added .iris-diff-text')?.textContent).toBe('const mode = "dark";');
    expect(detail.querySelector('[data-step-open-file="src/theme.ts"]')).not.toBeNull();

    const seeChanges = detail.querySelector<HTMLButtonElement>('[data-step-see-changes="src/theme.ts"]')!;
    seeChanges.click();
    expect(openRailTab).toHaveBeenCalledWith('changes');
    expect(railRequests.sessionChanges).toBe(true);
    expect(railRequests.sessionChangesFile).toBe('src/theme.ts');
  });
});

describe('ChangesTab focuses the requested file from See in Changes', () => {
  it('switches to session scope and focuses the matching file row', async () => {
    _resetChangesScopeForTest();
    railRequests.showSessionChanges('src/theme.ts');

    const root = mountEl(ChangesTab, {
      active: true,
      api: {
        loadChanges: vi.fn(async () => ({
          status: 'ok' as const,
          root: '/workspace/demo-app',
          branch: 'main',
          truncated: false,
          files: [],
        })),
        loadDiff: vi.fn(async () => ({ status: 'empty' as const, diff: '', reason: null })),
        loadNote: vi.fn(async () => ''),
        saveNote: vi.fn(async () => {}),
      },
      context: {
        session: {
          id: 'sess-1',
          agentId: 'agent-alpha',
          hostId: 'host-local',
          cwd: '/workspace/demo-app',
        },
        sessionHistoryFiles: {
          sessionKey: 'agent-alpha:sess-1',
          files: [
            { rawPath: 'README.md', oldRawPath: null, action: 'edited', editCount: 1, lastOrder: 1, inProgress: false },
            { rawPath: 'src/theme.ts', oldRawPath: null, action: 'edited', editCount: 1, lastOrder: 2, inProgress: false },
          ],
          callIds: new Set(['c1', 'c2']),
        },
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    const targetRow = root.querySelector<HTMLButtonElement>('[data-change-file="src/theme.ts"]')!;
    expect(targetRow).not.toBeNull();
    expect(document.activeElement).toBe(targetRow);
  });
});

describe('opened step actions layout', () => {
  it('places step file actions immediately after the file name instead of pushing them under the right work pane', async () => {
    const fsMod = 'node:fs';
    const pathMod = 'node:path';
    const urlMod = 'node:url';
    const fs = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (p: string, enc: 'utf8') => string;
    };
    const path = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };
    const url = (await import(/* @vite-ignore */ urlMod)) as {
      fileURLToPath: (u: string) => string;
    };
    const here = path.resolve(url.fileURLToPath(import.meta.url), '..');
    const appCss = fs.readFileSync(path.resolve(here, '../../app.css'), 'utf8');
    const fileBarRule = /\.iris-step-file-bar\s*\{[^}]*\}/.exec(appCss)?.[0] ?? '';
    const fileIdRule = /\.iris-step-file-id\s*\{[^}]*\}/.exec(appCss)?.[0] ?? '';
    expect(fileBarRule).toContain('justify-content: flex-start');
    expect(fileBarRule).not.toContain('space-between');
    expect(fileIdRule).toContain('flex: 0 1 auto');
  });
});
